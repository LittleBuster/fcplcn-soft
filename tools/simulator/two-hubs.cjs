'use strict';

const { mkdtempSync } = require('node:fs');
const { join } = require('node:path');
const product = require('../../config/product.json');
const { emptyHeating } = require('../../firmware/simulator/heating_mock.cjs');
const { emptySecurity } = require('../../firmware/simulator/security_mock.cjs');
const { createEngine } = require('../../hub/dist/src/engine.js');
const { engineOptions, loadConfig } = require('../../hub/dist/server/config.js');
const { HubControl } = require('../../hub/dist/server/control.js');
const { Scenes } = require('../../hub/dist/server/scenes.js');
const { SceneScheduler } = require('../../hub/dist/server/scheduler.js');
const { LabelStore } = require('../../hub/dist/server/storage.js');
const { MeteoHistoryStore } = require('../../hub/dist/server/meteo-history.js');
const { createMeteoHistoryQuery } = require('../../hub/dist/server/meteo-query.js');
const { ThermostatHistoryStore } = require('../../hub/dist/server/thermostat-history.js');
const { HeatingHistoryStore } = require('../../hub/dist/server/heating-history.js');
const { RuntimeHistoryStore } = require('../../hub/dist/server/runtime-history.js');

// Fixed wiring keeps the editable house descriptions independent of firmware schemas.
const channel = (item) => ({ enabled: true, revision: 1, items: [item] });
function preset(plc, index) {
  const { name, room, temperature, tank, irrigation } = plc;
  if (!name?.trim() || !room?.trim() || !Number.isFinite(temperature?.celsius))
    throw new Error('Укажите название ПЛК, помещение и температуру.');
  if (
    !Array.isArray(tank?.wet) ||
    ![2, 3].includes(tank.wet.length) ||
    !tank.wet.every((v) => typeof v === 'boolean')
  )
    throw new Error(`${name} — для бака укажите два или три датчика уровня в массиве wet.`);
  const phase = 'in-0/7';
  return {
    id: `${product.id}-sim-${index}`,
    name,
    room,
    macSuffix: index.toString(16).padStart(2, '0'),
    bootId: `sim-${index}`,
    temperatures: { air: temperature.celsius },
    tankLevels: { tank: tank.wet },
    activeInputs: [phase],
    controllers: {
      sockets: channel({
        id: 'socket',
        name: plc.socket,
        relayId: 'rly-0/1',
        inputId: '',
        state: true,
      }),
      lights: channel({
        id: 'light',
        name: plc.light,
        relayId: 'rly-0/2',
        inputId: '',
        state: false,
      }),
      meteo: channel({
        id: 'air',
        name: temperature.name,
        sensorType: 'dht22',
        portId: 'sens-0/1',
        address: '',
      }),
      thermostats: channel({
        id: 'thermo',
        name: 'Радиатор · ' + room,
        meteoId: 'air',
        relayId: 'rly-0/3',
        inputId: '',
        enabled: true,
        mode: 'heating',
        setpointC: temperature.setpoint,
        hysteresisC: 1,
      }),
      security: {
        ...emptySecurity(),
        ...channel({
          id: 'door',
          name: plc.security,
          inputId: 'in-0/1',
          sensorType: 'reed',
          entryDelay: false,
        }),
        exitDelaySeconds: 0,
      },
      tanks: channel({
        id: 'tank',
        name: tank.name,
        enabled: true,
        pumpRelayId: 'rly-0/4',
        valveRelayId: 'rly-0/5',
        levelInputs: tank.wet.map((_, i) => 'in-0/' + (i + 2)),
        fillLevel: 2,
      }),
      irrigation: channel({
        id: 'garden',
        name: irrigation.name,
        enabled: true,
        tankId: 'tank',
        relayId: 'rly-0/6',
        days: irrigation.days,
        startTime: irrigation.start,
        durationMinutes: irrigation.minutes,
      }),
      buttons: channel({
        id: 'button',
        name: 'Кнопка света',
        inputId: 'in-0/5',
        targetDeviceId: '',
        targetKind: 'lights',
        targetItemId: 'light',
      }),
      leaks: channel({
        id: 'water',
        name: 'Водоснабжение',
        relayId: 'rly-0/7',
        sensors: [{ id: 'tap', name: plc.leaks, inputId: 'in-0/6', contact: 'no' }],
      }),
      power: channel({
        id: 'line',
        name: 'Электроснабжение',
        phaseCount: 1,
        inputIds: [phase],
        notify: true,
      }),
      heating: {
        ...emptyHeating(),
        enabled: true,
        boilerRelayId: 'rly-0/8',
        airThermostatIds: ['thermo'],
      },
    },
  };
}

async function startHub(directory, home, offset) {
  const dataDir = mkdtempSync(join(directory, 'hub-'));
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo', FCPLCN_HUB_DATA_DIR: dataDir }, []);
  const demoPresets = home.plcs.map((plc, i) => preset(plc, offset + i + 1));
  const labels = new LabelStore(dataDir);
  const meteo = new MeteoHistoryStore(dataDir, true);
  const thermostats = await ThermostatHistoryStore.open(undefined, { demo: true });
  const heating = await HeatingHistoryStore.open(undefined, { demo: true });
  const runtime = await RuntimeHistoryStore.open();
  const engine = createEngine({
    ...engineOptions(config, product, {
      labels: labels.load(),
      onLabelsChanged: (value) => labels.save(value),
      onMeteo: (id, data, at) => meteo.record(id, data, at),
      onThermostats: (device) => thermostats.observeDevice(device),
      onHeating: (device, alarm) => heating.observeDevice(device, alarm),
      onOutput: (id, generation, report) => runtime.record(id, generation, report),
    }),
    demoPresets,
  });
  let control, scheduler, scenes;
  async function close() {
    scheduler?.stop();
    await control?.close();
    await scenes?.stop();
    await engine.stop();
    await Promise.all([meteo.close(), thermostats.close(), heating.close(), runtime.close()]);
  }
  try {
    await engine.start();
    meteo.seedDemo(engine.snapshot().devices);
    scenes = new Scenes(engine, { directory: dataDir });
    scenes.update(
      'prepare',
      1,
      demoPresets.map(({ id }, index) => ({
        id: 'light-' + index,
        deviceId: id,
        controller: 'lights',
        itemId: 'light',
        value: true,
      })),
    );
    scheduler = new SceneScheduler(scenes, { directory: dataDir });
    control = new HubControl({
      engine,
      scenes,
      scheduler,
      product,
      mode: 'demo',
      dataDir,
      meteoHistory: createMeteoHistoryQuery(
        meteo,
        (id) => engine.snapshot().devices.find((device) => device.id === id),
        (id) => labels.load()[id]?.name,
      ),
      thermostatHistory: thermostats.query.bind(thermostats),
      heatingHistory: heating.query.bind(heating),
      runtimeHistory: runtime.query.bind(runtime),
    });
    scheduler.start();
    const sensor = (plc) => (plc ? { deviceId: plc.id, itemId: 'air' } : null);
    control.updatePultSettings({
      baseRevision: control.pultSettings().revision,
      temperatureSource: sensor(demoPresets[0]),
      secondaryTemperatureSource: sensor(demoPresets[1]),
    });
    return { control, close, dataDir };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { startHub };
