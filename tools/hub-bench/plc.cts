/**
 * @file plc.cts
 * @brief Generate representative virtual controller traffic for hub load tests.
 */
'use strict';

const { randomUUID }: typeof import('node:crypto') = require('node:crypto');
const mqtt = require('mqtt');
const product = require('./product.json');
const { createDemo } = require('/app/hub/dist/src/protocol/demo.js');

// Extract the hub's own telemetry format once. Never expose the demo's service or keys.
type Frames = Record<
  string,
  {
    bootId: string;
    uptimeMs: number;
    uptimeSec: number;
    sequence: number;
    items: { name: string; sensors: unknown[]; valveOpen: boolean; sensorName: string }[];
  }
>;
/** @brief Capture representative PLC reports to seed the benchmark fleet. */
async function templates() {
  const frames: Frames = {};
  const demo = createDemo(
    {
      /** @brief Admit a test device to the in-memory transport. */
      permitDevice() {},
      /** @brief Remove the test device from the active transport registry. */
      forgetDevice() {},
      snapshot: () => ({ devices: [] }),
      /** @brief Forward a received message to the corresponding test endpoint. */
      receive(topic: string, body: string) {
        const [, id, ...path] = topic.split('/');
        const route = path.join('/');
        if (!route.endsWith('/status')) return;
        const room = route === 'controllers/security/status' ? 'garage' : 'utility';
        if (id !== product.id + '-demo-' + room) return;
        const data = JSON.parse(body);
        delete data.ports;
        if (data.items) data.items = data.items.slice(0, 1);
        frames[route] = data;
      },
    },
    product,
  );
  await demo.stop();
  return frames;
}

/** @brief Drive a virtual PLC through the benchmark's message transport. */
function simulate(n: number, frames: Frames) {
  const id = product.id + '-bench-' + String(n).padStart(2, '0');
  const bootId = randomUUID();
  const data = structuredClone(frames);
  const head = data['system/status'];
  const state = (kind: string) => data['controllers/' + kind + '/status'];
  const item = (kind: string) => state(kind).items[0];

  Object.assign(head, { deviceId: id, sequence: 0, ethernetLinkUp: true, wifiConnected: false });
  Object.assign(state('security'), {
    armed: false,
    triggered: false,
    phase: 'disarmed',
    sirenActual: false,
  });
  Object.assign(item('security'), {
    closed: true,
    active: false,
    inputLevel: false,
    latched: false,
  });
  Object.assign(state('power'), {
    enabled: true,
    items: [
      {
        id: 'mains',
        name: 'Ввод',
        notify: false,
        phaseCount: 3,
        inputIds: ['in-0/12', 'in-0/13', 'in-0/14'],
        phasePresent: [true, true, true],
        phaseAlarms: [false, false, false],
      },
    ],
  });
  Object.assign(state('heating'), {
    enabled: true,
    boilerAssigned: true,
    pumpAssigned: true,
    pumpActual: true,
  });
  Object.assign(item('irrigation'), { enabled: true, waterAvailable: true });
  Object.assign(item('tanks'), { available: true, error: null });
  Object.assign(item('thermostats'), { holdReason: '', holdRemainingSeconds: 0 });
  item('leaks').sensors = item('leaks').sensors.slice(0, 1);
  item('leaks').valveOpen = true;
  for (const payload of Object.values(data)) {
    payload.bootId = bootId;
    if (payload.items) payload.items[0].name += ' ' + n;
  }
  item('thermostats').sensorName = item('meteo').name;

  const prefix = product.id + '/' + id + '/';
  const availability = prefix + 'availability';
  const request = product.id + '/hub/status/request';
  const client = mqtt.connect('mqtt://broker:1883', {
    clientId: id,
    protocolVersion: 5,
    clean: true,
    queueQoSZero: false,
    reconnectPeriod: 2000,
    connectTimeout: 5000,
    will: { topic: availability, payload: 'offline', qos: 0, retain: true },
  });
  let uptime = 0;
  let heartbeat = -Infinity;
  /** @brief Capture outgoing messages for assertions about delivery. */
  function send(force = false) {
    if (!client.connected) return;
    const t = Math.floor(performance.now());
    uptime = Math.max(uptime + 1, 120000 + t + n * 500);
    const temperatureC = +(21 + 1.6 * Math.sin(t / 37000 + n)).toFixed(1);
    const active = temperatureC < 21;
    const toggle = (interval: number) => (Math.floor(t / interval) + n) % 2 === 0;
    for (const kind of ['sockets', 'lights']) {
      const on = toggle(kind === 'lights' ? 29000 : 45000);
      Object.assign(item(kind), { actual: on, state: on });
    }
    Object.assign(item('meteo'), {
      temperatureC,
      ageMs: 60,
      humidityPct: +(51 + 5 * Math.sin(t / 65000 + n)).toFixed(1),
    });
    Object.assign(item('thermostats'), {
      temperatureC,
      actual: active,
      state: active,
      sensorAvailable: true,
    });
    const full = toggle(62000);
    Object.assign(item('tanks'), {
      levelsWet: [true, full],
      levelPct: full ? 100 : 50,
      pumpActual: !full,
      valveActual: !full,
    });
    Object.assign(state('heating'), {
      boilerActual: active,
      supplyTemperatureC: temperatureC + 35,
      returnTemperatureC: temperatureC + 25,
      pumpSupplyTemperatureC: temperatureC + 12,
      pumpReturnTemperatureC: temperatureC + 8,
    });
    for (const [route, payload] of Object.entries(data)) {
      if (payload === head) {
        if (!force && t - heartbeat < 9800) continue;
        heartbeat = t;
        head.uptimeSec = Math.floor(uptime / 1000);
        head.sequence++;
      } else {
        payload.uptimeMs = uptime;
      }
      client.publish(prefix + route, JSON.stringify(payload), { qos: 0, retain: true });
    }
  }

  client.on('connect', () => {
    client.subscribe(request, { qos: 0 });
    client.publish(availability, 'online', { qos: 0, retain: true });
    send(true);
    console.log('online', id);
  });
  client.on('error', (error: NodeJS.ErrnoException) =>
    console.error(id, error.code || 'MQTT error'),
  );
  client.on('message', (topic: string, body: Buffer) => {
    if (topic === request && body.toString() === '1') send(true);
  });
  setInterval(send, 2000);
}

templates().then((frames) => {
  for (let i = 0; i < 10; i++) setTimeout(simulate, i * 173, i + 1, frames);
});
