/**
 * @file cloud.cts
 * @brief Authenticated Home client and projection of cloud snapshots.
 */
'use strict';
import type { WireObject, CloudSession, TileLayout, User, Home, Channel } from './model.js';

/** Only the main process owns HTTPS credentials. This client has no generic IPC request method. */
const { createHash, randomUUID }: typeof import('node:crypto') = require('node:crypto');
const {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const https: typeof import('node:https') = require('node:https');
const { join }: typeof import('node:path') = require('node:path');
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises');
const { cameraRoute, cameraResult, cameraResponse, cameraError } = require('./camera-client.cts');
const {
  validLeakRevision,
  validLeakTelemetry,
  leakStatus,
  valveCommand,
  projectSecurity,
  securityPhase,
  houseSecurityAction,
  missingHouseSecurity,
} = require('./generated/cloud.cjs');
const { portalRoute, portalResult, saveLog, saveBackup } = require('./portal-client.cts');
const { watchNotifications } = require('./notification-client.cts');
const illustrations = Object.freeze(require('../cloud/shared/home-illustrations.json'));
const isIllustration = (value: unknown) =>
  typeof value === 'string' && Object.hasOwn(illustrations, value);

/** @brief Expose a Home request failure with a stable client code and HTTP status. */
class ClientError extends Error {
  readonly code: string;
  readonly status: number;
  /** @brief Use status zero when the operation failed without an HTTP response. */
  constructor(message: string, code = 'FAILED', status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** @brief Reject operations outside the current account permissions. */
function deny(): never {
  throw new ClientError('Недостаточно прав для этого действия.', 'FORBIDDEN', 403);
}
/** @brief Signal that Home needs a new authenticated session. */
function expired(): never {
  throw new ClientError('Войдите в облако заново.', 'SESSION_EXPIRED', 401);
}
/** @brief Reject a command whose underlying snapshot has changed. */
function stale(): never {
  throw new ClientError('Состояние изменилось. Обновите показания.', 'STALE');
}
/** @brief Report a write for which the PLC returned no usable confirmation. */
function unconfirmed(): never {
  throw new ClientError(
    'Выполнение не подтверждено. Проверьте состояние устройства.',
    'UNCONFIRMED',
  );
}
const illustrationUnconfirmed = () => {
  throw new ClientError(
    'Облако не подтвердило сохранение изображения. Обновите список домов.',
    'UNCONFIRMED',
  );
};
const layoutUnconfirmed = () => {
  throw new ClientError('Облако не подтвердило порядок плиток. Обновите пульт.', 'UNCONFIRMED');
};
/** @brief Reject an invalid request before sending it to the cloud. */
function invalid(): never {
  throw new ClientError('Облако вернуло неполные данные. Проверьте адрес сервера.');
}
const record = (value: unknown): value is WireObject =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const rows = (value: unknown): WireObject[] => (Array.isArray(value) ? value.filter(record) : []);
const text = (value: unknown, fallback = '') =>
  typeof value === 'string'
    ? value
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, 256) || fallback
    : fallback;
const flag = (value: unknown) => (typeof value === 'boolean' ? value : null);
const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const itemId = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(value);
const validBootId = (value: unknown) => typeof value === 'string' && /^[\w-]{1,96}$/.test(value);
const uuid = (value: unknown) =>
  typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value);
const revision = (value: number) => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const switches = new Set(['lights', 'sockets']);
const controllers = [
  'lights',
  'sockets',
  'thermostats',
  'tanks',
  'irrigation',
  'security',
  'meteo',
  'leaks',
];
const tileId =
  /^fcplcn-[\w-]{1,96}\/(lights|sockets|thermostats|meteo|irrigation|security|tanks|leaks|power|heating)\/[\w-]{1,32}$/;
const maxLayoutRevision = 2147483647;
const maxTiles = 2048;
const validPosition = (value: number) => Number.isInteger(value) && value >= 0 && value < maxTiles;

/** @brief Derive a separate page-position file per account and home. */
function positionFile(directory: string, session: CloudSession, home: Home) {
  const key = createHash('sha256')
    .update(JSON.stringify([session.origin, session.user.id, home.id]))
    .digest('hex');
  return join(directory, key + '.json');
}

/** @brief Check the tile identifiers, revision and maximum layout size. */
function validLayout(value: unknown) {
  if (
    !record(value) ||
    !Number.isInteger(value.revision) ||
    value.revision < 0 ||
    value.revision > maxLayoutRevision ||
    !Array.isArray(value.order) ||
    value.order.length > maxTiles
  )
    return false;
  const seen = new Set();
  for (const id of value.order) {
    if (typeof id !== 'string' || !tileId.test(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** @brief Validate a saved layout against the submitted order. */
function layoutReply(status: number, data: TileLayout, sent?: TileLayout) {
  if ([404, 405, 501].includes(status))
    throw new ClientError('Обновите облако, чтобы менять порядок плиток.', 'UPDATE_REQUIRED');
  if (status === 409)
    throw new ClientError('Порядок плиток уже изменился. Обновите пульт.', 'STALE');
  if (status === 400)
    throw new ClientError('Облако отклонило порядок плиток. Обновите пульт.', 'INVALID_LAYOUT');
  if (status !== 200 || !validLayout(data)) {
    if (sent) layoutUnconfirmed();
    throw new ClientError('Не удалось получить порядок плиток из облака.');
  }
  if (
    sent &&
    (data.revision !== sent.revision + 1 ||
      data.order.length !== sent.order.length ||
      data.order.some((id, i) => id !== sent.order[i]))
  )
    layoutUnconfirmed();
  return { order: data.order, revision: data.revision };
}

/** @brief Normalize an HTTPS cloud address and reject embedded credentials. */
function originOf(input: unknown) {
  try {
    if (typeof input !== 'string' || /[\\?#@\s]/.test(input.trim())) throw Error();
    const url = new URL(input.includes('://') ? input.trim() : 'https://' + input.trim());
    if (
      url.protocol === 'https:' &&
      url.hostname &&
      url.pathname === '/' &&
      !url.username &&
      !url.password
    )
      return url.origin;
  } catch {}
  throw new ClientError('Укажите HTTPS-адрес облака без пути, логина и пароля.', 'INVALID_ORIGIN');
}

interface RequestOptions {
  method: string;
  headers: Record<string, string>;
  body?: Buffer | string;
  signal: AbortSignal;
  media?: boolean;
  log?: boolean;
  progress?: (percent: number) => void;
}
interface Reply {
  status: number;
  data: WireObject;
  cookies: string[];
  body?: Response['body'];
}
/** @brief Send a cloud request and bound the response size. */
function httpsRequest(
  url: URL,
  { method, headers, body, signal, media, log, progress }: RequestOptions,
): Promise<Reply | Response> {
  // Keep the downloadable response streaming and never forward a session to a redirect.
  if (media) return fetch(url, { method, headers, signal, redirect: 'manual' });
  // Native HTTPS does not follow redirects or transfer cookies to another origin.
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        headers,
        signal,
        agent: false,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > (log ? 8 : 4) * 1024 * 1024) response.destroy(new Error('size'));
          else chunks.push(chunk);
        });
        response.once('error', reject);
        response.once('end', () => {
          let data;
          const type = response.headers['content-type']?.split(';')[0];
          if (log && type === 'text/plain') data = Buffer.concat(chunks).toString('utf8');
          else if (type === 'application/json') {
            try {
              data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {}
          }
          resolve({
            status: response.statusCode!,
            data,
            cookies: response.headers['set-cookie'] || [],
          });
        });
      },
    );
    req.once('error', reject);
    if (!progress) return req.end(body);
    // Keep at most one firmware chunk in flight. A completed upload is not yet
    // confirmation that the server verified the image.
    let offset = 0;
    function send(error?: Error | null) {
      if (error || req.destroyed || signal.aborted) return;
      progress!(Math.floor((offset * 100) / body!.length));
      if (offset === body!.length) return req.end();
      const start = offset;
      offset = Math.min(body!.length, start + 64 * 1024);
      req.write((body as Buffer).subarray(start, offset), send);
    }
    send();
  });
}

/** @brief Keep only public profile fields in renderer data. */
function userView(row: WireObject) {
  if (!uuid(row?.id) || !text(row.username)) invalid();
  return {
    id: row.id,
    name: text(row.name, row.username),
    username: text(row.username),
    email: text(row.email) || null,
    ...(uuid(row.avatarVersion) && { avatarVersion: row.avatarVersion }),
    isAdmin: row.isAdmin === true,
    notificationsEnabled: row.notificationsEnabled === true,
    totpEnabled: row.totpEnabled === true,
  };
}

/** @brief Normalize cloud permissions for the home selector. */
function homeRole(home: Home, user: User) {
  // Cloud grants administrators full access even if a previous invitation was for viewing.
  return home.role === 'viewer' && user.isAdmin && home.canConfigure === true ? 'owner' : home.role;
}

/** @brief Project the home name, illustration and current permissions. */
function homeView(home: Home, user: User) {
  if (!uuid(home?.id) || !['viewer', 'operator', 'owner'].includes(home.role)) invalid();
  return {
    id: home.id,
    name: text(home.name, 'Дом'),
    illustration: isIllustration(home.illustration) ? home.illustration : 'house',
    role: homeRole(home, user),
    canConfigure: home.canConfigure === true,
    securityControl: home.securityControl === true,
  };
}

/** @brief Compare the authorization scope of two home records. */
function sameAccess(before: Home, now: Home | undefined) {
  return (
    now &&
    now.role === before.role &&
    now.canConfigure === before.canConfigure &&
    now.securityControl === before.securityControl
  );
}

/** @brief Keep the last confirmed overview readable until the newest request for this home succeeds. */
function beginSnapshot(session: CloudSession, homeId: string) {
  // Each request owns its slot. A newer read or an access change detaches it from the cache.
  const slot = { data: session.snapshots.get(homeId)?.data };
  session.snapshots.set(homeId, slot);
  return slot;
}

/** @brief Keep one emergency close available during a scene, from either Home control surface. */
function beginWrite(session: CloudSession, action: 'scene' | 'close' | 'command') {
  const busy = (session.busy ??= {});
  if (busy.command || (busy.scene && action !== 'close'))
    throw new ClientError('Дождитесь завершения предыдущей команды.');
  const slot = action === 'scene' ? 'scene' : 'command';
  busy[slot] = true;
  return () => {
    delete busy[slot];
    if (!busy.scene && !busy.command) session.busy = undefined;
  };
}

// Check the private export envelope, including fields omitted from normal
// configuration reads. The PLC validates each module when restoring it.
/** @brief Validate a PLC configuration backup before saving it. */
function backupJson(data: WireObject, deviceId: string, product: string) {
  const config = data?.config;
  if (
    data?.format !== 'fcplcn-config' ||
    data.product !== product ||
    data.sourceDeviceId !== deviceId ||
    !Number.isInteger(data.version) ||
    data.version < 1 ||
    typeof data.boardId !== 'string' ||
    !data.boardId ||
    config?.hardware?.boardId !== data.boardId ||
    typeof config.device?.name !== 'string' ||
    !record(config.time) ||
    !record(config.ethernet) ||
    ![config.wifi?.ap, config.wifi?.sta, config.linux].every(
      (settings) => typeof settings?.password === 'string',
    ) ||
    !data.user?.username ||
    !data.user.salt ||
    !data.user.hash ||
    !Array.isArray(data.controllers?.sockets?.items)
  )
    throw new ClientError('ПЛК вернул неполную конфигурацию. Файл не сохранён.');
  // The firmware importer measures file bytes, including whitespace.
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > 32 * 1024)
    throw new ClientError('Конфигурация превышает лимит импорта ПЛК в 32 КБ.');
  return json;
}

// Public reading fields consumed by the hub's PultControlTile and PultMonitoringTile.
// Do not forward controller configuration, management capabilities or the raw overview.
const inRange = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
const percentage = (value: unknown) => inRange(value, 0, 100);
const temperature = (value: unknown) => inRange(value, -273.15, 300);
const relay = (value: unknown) =>
  typeof value === 'string' && /^rly-\d{1,3}\/\d{1,3}$/.test(value) ? value : '';
const remoteTank = (value: unknown) =>
  typeof value === 'string' && /^fcplcn-[\w-]{1,97}\/[\w-]{1,32}$/.test(value);

/** @brief Normalize the watering schedule from controller data. */
function irrigationSchedule(item: WireObject) {
  const validDays =
    Array.isArray(item.days) &&
    item.days.length <= 7 &&
    new Set(item.days).size === item.days.length &&
    item.days.every((day: number) => Number.isInteger(day) && day >= 1 && day <= 7);
  const remote = remoteTank(item.tankId);
  return {
    days: validDays ? [...item.days] : [],
    startTime:
      typeof item.startTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(item.startTime)
        ? item.startTime
        : '',
    durationMinutes: Number.isInteger(item.durationMinutes)
      ? inRange(item.durationMinutes, 1, 1440)
      : null,
    tankId: item.tankId === '' || itemId(item.tankId) || remote ? item.tankId : null,
    ...(remote && { tankSourceLabel: text(item.tankSourceLabel, item.tankId) }),
  };
}

/** @brief Derive the discrete water level from available sensor readings. */
function tankLevel(item: WireObject) {
  const levels = item.levelsWet;
  if (
    !Array.isArray(levels) ||
    !levels.length ||
    levels.length > 3 ||
    !levels.every((wet, index) => typeof wet === 'boolean' && (!wet || !index || levels[index - 1]))
  )
    return null;
  const measured = Math.round((100 * levels.filter(Boolean).length) / levels.length);
  return measured === item.levelPct ? measured : null;
}

/** @brief Select controller fields needed by the shared tile components. */
function controlItem(kind: string, item: WireObject, fresh: boolean) {
  const reading: WireObject = {
    id: item.id,
    name: text(item.name, item.id),
    available: fresh && item.available === true,
    error: fresh ? text(item.error) || null : null,
  };
  if (switches.has(kind) || ['thermostats', 'irrigation'].includes(kind))
    reading.actual = fresh ? flag(item.actual) : null;
  if (['thermostats', 'tanks', 'irrigation'].includes(kind))
    reading.enabled = fresh ? flag(item.enabled) : null;
  if (kind === 'meteo') {
    reading.temperatureC = reading.available ? temperature(item.temperatureC) : null;
    reading.sensorType = ['onewire', 'dht22', 'modbus_rtu', 'ntc10k'].includes(item.sensorType)
      ? item.sensorType
      : '';
    if (item.sensorModel === 'ntc10k') reading.sensorModel = 'ntc10k';
    reading.humidityPct = reading.available ? percentage(item.humidityPct) : null;
  } else if (kind === 'thermostats') {
    reading.mode = item.mode === 'cooling' ? 'cooling' : 'heating';
    reading.state = fresh ? flag(item.state) : null;
    reading.inhibited = fresh && item.inhibited === true;
    // The sensor can still measure while regulation is switched off or the relay is unavailable.
    reading.sensorAvailable = fresh && (item.sensorAvailable ?? item.available) === true;
    reading.available =
      reading.sensorAvailable && (item.available ?? item.sensorAvailable) === true;
    reading.temperatureC = reading.sensorAvailable ? temperature(item.temperatureC) : null;
    reading.setpointC = fresh ? inRange(item.setpointC, -55, 125) : null;
  } else if (kind === 'tanks') {
    reading.levelsWet =
      Array.isArray(item.levelsWet) && item.levelsWet.length <= 3
        ? item.levelsWet.map((value: number) => (fresh ? flag(value) : null))
        : [];
    reading.levelPct = reading.available && reading.enabled ? tankLevel(item) : null;
    reading.pumpRelayId = relay(item.pumpRelayId);
    reading.valveRelayId = relay(item.valveRelayId);
    reading.pumpActual = fresh ? flag(item.pumpActual) : null;
    reading.valveActual = fresh ? flag(item.valveActual) : null;
  } else if (kind === 'irrigation') {
    Object.assign(reading, irrigationSchedule(item));
    reading.waterAvailable = fresh ? flag(item.waterAvailable) : null;
    reading.valveActual = fresh ? flag(item.valveActual) : null;
  } else if (kind === 'leaks') {
    reading.latched = fresh ? flag(item.latched) : null;
    reading.valveOpen = fresh ? flag(item.valveOpen) : null;
    reading.sensors = rows(item.sensors)
      .slice(0, 16)
      .filter((sensor) => itemId(sensor.id))
      .map((sensor) => ({
        id: sensor.id,
        name: text(sensor.name, sensor.id),
        wet: fresh ? flag(sensor.wet) : null,
        latched: fresh ? flag(sensor.latched) : null,
      }));
  }
  return reading;
}

/** @brief Build a tile model and mark readings from stale modules unavailable. */
function tileEntry(d: Channel, device: WireObject, source: WireObject, item?: WireObject) {
  const kind = d.controller;
  const fresh = device.online && source.fresh === true;
  const entry: WireObject = {
    key: d.id,
    kind,
    room: d.room,
    device,
  };
  if (kind === 'power') {
    entry.module = { fresh, enabled: source.enabled === true };
    entry.line = { id: d.itemId, name: d.name, phasePresent: d.phasePresent };
  } else if (kind === 'heating') {
    const boilerAssigned = source.boilerAssigned === true;
    const pumpAssigned = source.pumpAssigned === true;
    entry.module = {
      fresh,
      enabled: source.enabled === true,
      boilerAssigned,
      pumpAssigned,
      boilerActual: fresh && boilerAssigned ? flag(source.boilerActual) : null,
      pumpActual: fresh && pumpAssigned ? flag(source.pumpActual) : null,
      floorTemperatures: rows(source.floorTemperatures)
        .slice(0, 16)
        .filter((zone) => itemId(zone.id))
        .map((zone) => ({
          id: zone.id,
          name: text(zone.name, zone.id),
          temperatureC: fresh ? temperature(zone.temperatureC) : null,
        })),
    };
    for (const key of probeKeys) entry.module[key] = fresh ? temperature(source[key]) : null;
  } else {
    const data = source.data;
    entry.module = { kind, fresh, data: { enabled: data.enabled === true } };
    entry.item = controlItem(kind, item!, fresh);
    if (kind === 'security') {
      Object.assign(entry.module.data, {
        armed: d.value,
        triggered: d.triggered,
        readyToArm: fresh && data.readyToArm === true,
        phase: d.phase,
      });
    }
  }
  return entry;
}

const probeKeys = [
  'supplyTemperatureC',
  'returnTemperatureC',
  'pumpSupplyTemperatureC',
  'pumpReturnTemperatureC',
] as const;

/** @brief Validate the reference to a temperature sensor. */
function projectTemperatureSource(source: WireObject) {
  if (
    typeof source?.deviceId !== 'string' ||
    !/^fcplcn-[\w-]{1,96}$/.test(source.deviceId) ||
    !itemId(source.itemId)
  )
    return null;
  return {
    deviceId: source.deviceId,
    itemId: source.itemId,
    deviceName: text(source.deviceName, source.deviceId),
    itemName: text(source.itemName, source.itemId),
  };
}

// Older hubs omit the preference. A deliberate empty selection is distinct from that.
/** @brief Normalize the two optional dashboard temperature sources. */
function projectTemperatureSettings(settings: WireObject) {
  if (!record(settings)) return undefined;
  const { revision, temperatureSource, secondaryTemperatureSource } = settings;
  return {
    revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
    temperatureSource: projectTemperatureSource(temperatureSource),
    ...(secondaryTemperatureSource && {
      secondaryTemperatureSource: projectTemperatureSource(secondaryTemperatureSource),
    }),
  };
}

/** @brief Bind a click to the displayed selection without sending PLC configuration to the renderer. */
function commandBase(...selection: unknown[]) {
  return createHash('sha256').update(JSON.stringify(selection)).digest('base64url');
}

/** @brief Build a dashboard snapshot for the current access level. */
function project(snapshot: WireObject, home: Home, user: User, includeTiles = false) {
  if (!Array.isArray(snapshot.devices) || !record(snapshot.scenes)) invalid();
  const online = snapshot.cloud?.online === true && snapshot.broker?.connected === true;
  const admin = user.isAdmin && home.canConfigure;
  const operator = online && home.role !== 'viewer';
  const control = operator && !snapshot.scenes.activeRun;
  const devices: Channel[] = [],
    plcs = [],
    scenes = [];
  for (const plc of rows(snapshot.devices)) {
    if (typeof plc.id !== 'string' || !/^fcplcn-[\w-]{1,96}$/.test(plc.id)) continue;
    const active = online && plc.online === true && plc.status === 'online';
    const validBoot = validBootId(plc.bootId);
    const canControl = control && validBoot;
    const name = text(plc.name, plc.id);
    const room = text(plc.room, name);
    // IrrigationCard also looks up device.controllers.tanks when used outside the pult.
    const tileDevice: WireObject = {
      id: plc.id,
      name,
      room,
      online: active,
      controllers: {},
      status: active ? 'online' : plc.status === 'offline' ? 'offline' : 'stale',
    };
    plcs.push({
      id: plc.id,
      name,
      room,
      online: active,
      boardId: text(plc.boardId),
      firmwareVersion: text(plc.firmwareVersion),
    });
    function channel(controller: string, item: WireObject, fresh: boolean) {
      const device: Channel = {
        id: plc.id + '/' + controller + '/' + item.id,
        name: text(item.name, item.id),
        room,
        deviceId: plc.id,
        deviceName: name,
        controller,
        itemId: item.id,
        online: fresh,
        writable: false,
        value: null,
      };
      devices.push(device);
      return device;
    }
    // Omit live measurements and output demand. Changing those does not reassign the control.
    function bind(device: Channel, data: WireObject, item?: WireObject) {
      if (!device.writable && !device.canOpen) return;
      device.commandBase = commandBase(
        home.id,
        device.id,
        device.name,
        device.room,
        device.deviceName,
        plc.bootId,
        plc.connectionGeneration,
        data.revision,
        data.commandRevisionVersion,
        data.commandSequence,
        device.value,
        device.setpointC,
        device.valveOpen,
        item?.closeSequence,
        item?.relayId,
        item?.pumpRelayId,
        item?.valveRelayId,
        device.controller === 'security' && [
          device.phase,
          data.hubSync?.modeRevision,
          snapshot.houseSecurity?.revision,
        ],
      );
    }
    for (const kind of controllers) {
      const module = plc.controllers?.[kind],
        data = module?.data;
      if (!record(data)) continue;
      const fresh = active && module.fresh === true && data.enabled === true;
      if (kind === 'security') {
        const alarm = channel(kind, { id: 'alarm', name: 'Охрана' }, fresh);
        alarm.value = fresh ? flag(data.armed) : null;
        alarm.phase = fresh ? securityPhase(data) : null;
        alarm.triggered = fresh ? alarm.phase === 'alarm' : null;
        alarm.writable =
          canControl &&
          (home.securityControl || admin) &&
          alarm.value !== null &&
          !snapshot.houseSecurity?.busy &&
          (alarm.value || data.readyToArm === true);
        bind(alarm, data);
        if (includeTiles) {
          alarm.siren = fresh ? flag(data.sirenActual) : null;
          alarm.remaining = fresh ? inRange(data.remainingSeconds, 0, 3600) : null;
          alarm.reason = fresh
            ? text(data.alarmReason) || text(data.armBlockReason) || text(data.error)
            : '';
          alarm.zones = rows(data.items)
            .filter((zone) => itemId(zone.id))
            .map((zone) => ({
              id: zone.id,
              name: text(zone.name, zone.id),
              input: text(zone.inputId),
              ...(text(zone.sensorType) && { sensorType: text(zone.sensorType) }),
              active: fresh && zone.available === true ? flag(zone.active) : null,
              latched: fresh && alarm.value === true && zone.latched === true,
              error: fresh ? text(zone.error) : '',
            }));
          alarm.tile = tileEntry(alarm, tileDevice, module, { id: 'alarm', name: alarm.name });
        }
        continue;
      }
      for (const item of rows(data.items)) {
        if (!itemId(item.id)) continue;
        const device = channel(kind, item, fresh);
        const available = fresh && item.available === true;
        if (switches.has(kind)) {
          device.value = available ? flag(item.actual) : null;
          device.writable = canControl && device.value !== null && revision(data.revision);
        } else if (kind === 'leaks') {
          const sensors = rows(item.sensors);
          const wet = item.latched === true || sensors.some((sensor) => sensor.wet === true);
          const dry =
            item.latched === false &&
            available &&
            sensors.length > 0 &&
            sensors.every((sensor) => sensor.wet === false);
          device.value = !fresh ? null : wet ? true : dry ? false : null;
          device.valveOpen = fresh ? flag(item.valveOpen) : null;
          // HubControl explicitly allows closing the water during a scene.
          device.canClose = operator && validBoot && fresh && plc.management?.supported === true;
          // A new alarm or a scene moving the valve must not invalidate an emergency close.
          if (device.canClose)
            device.closeBase = commandBase(
              home.id,
              device.id,
              plc.bootId,
              plc.connectionGeneration,
              data.revision,
              item.relayId,
            );
          device.canOpen =
            canControl &&
            device.canClose &&
            admin &&
            validLeakRevision(data.revision) &&
            validLeakTelemetry(item) &&
            leakStatus(item, fresh, data.enabled).canOpen;
        } else if (kind !== 'meteo') {
          device.value = fresh ? flag(item.enabled) : null;
          device.writable =
            canControl &&
            device.value !== null &&
            (data.commandRevisionVersion !== 1 || revision(data.revision));
          device.actual = fresh ? flag(item.actual) : null;
        }
        if (kind === 'meteo' || kind === 'thermostats') {
          const measured =
            kind === 'meteo'
              ? available
              : fresh && (item.sensorAvailable ?? item.available) === true;
          device.temperatureC = measured ? temperature(item.temperatureC) : null;
          device.humidityPct = measured ? percentage(item.humidityPct) : null;
        }
        if (kind === 'thermostats') {
          device.mode = item.mode === 'cooling' ? 'cooling' : 'heating';
          device.setpointC = fresh ? inRange(item.setpointC, -55, 125) : null;
          device.setpointWritable =
            device.writable &&
            admin &&
            device.setpointC !== null &&
            plc.management?.supported === true &&
            !plc.management.busy &&
            revision(data.revision);
        }
        if (kind === 'tanks' || kind === 'irrigation') {
          device.valveActual = fresh ? flag(item.valveActual) : null;
          if (kind === 'tanks') {
            device.levelPct = available && item.enabled === true ? tankLevel(item) : null;
            device.pumpActual = fresh ? flag(item.pumpActual) : null;
          }
        }
        bind(device, data, item);
        if (includeTiles) device.tile = tileEntry(device, tileDevice, module, item);
      }
    }
    const power = plc.monitoring?.power;
    for (const line of rows(power?.items)) {
      if (
        !itemId(line.id) ||
        !Array.isArray(line.phasePresent) ||
        ![1, 3].includes(line.phasePresent.length)
      )
        continue;
      const fresh = active && power.fresh === true && power.enabled === true;
      const device = channel('power', line, fresh);
      device.phasePresent = line.phasePresent.map((value: boolean | null) =>
        fresh ? flag(value) : null,
      );
      device.value = device.phasePresent.includes(false)
        ? false
        : device.phasePresent.includes(null)
          ? null
          : true;
      if (includeTiles) device.tile = tileEntry(device, tileDevice, power);
    }
    const heat = plc.monitoring?.heating;
    if (heat && (heat.boilerAssigned === true || heat.pumpAssigned === true)) {
      const fresh = active && heat.fresh === true;
      const device = channel('heating', { id: 'automation', name: 'Отопление' }, fresh);
      // The switch controls PLC automation. Both relays can be idle while it is enabled.
      device.value = fresh ? flag(heat.enabled) : null;
      device.writable =
        admin &&
        canControl &&
        device.value !== null &&
        heat.sceneControl === true &&
        heat.boilerAssigned === true &&
        revision(heat.revision) &&
        Number.isSafeInteger(plc.connectionGeneration) &&
        plc.connectionGeneration >= 0 &&
        plc.management?.supported === true &&
        !plc.management.busy;
      device.boilerActual = fresh && heat.boilerAssigned ? flag(heat.boilerActual) : null;
      device.pumpActual = fresh && heat.pumpAssigned ? flag(heat.pumpActual) : null;
      const outputs = [
        heat.boilerAssigned ? device.boilerActual : false,
        heat.pumpAssigned ? device.pumpActual : false,
      ];
      device.actual = outputs.includes(true) ? true : outputs.includes(null) ? null : false;
      bind(device, heat);
      for (const key of probeKeys) device[key] = fresh ? temperature(heat[key]) : null;
      if (includeTiles) device.tile = tileEntry(device, tileDevice, heat);
    }
  }
  for (const scene of rows(snapshot.scenes.definitions)) {
    if (typeof scene.id !== 'string' || !/^[\w-]{1,64}$/.test(scene.id)) continue;
    const actions = rows(scene.actions);
    const restricted = actions.some(
      (a) => a.controller === 'heating' || (a.controller === 'leaks' && a.value),
    );
    const security =
      houseSecurityAction(scene.id) !== null || actions.some((a) => a.controller === 'security');
    const versioned = snapshot.scenes.runRevisionVersion === 1;
    const valid = !versioned || revision(scene.revision);
    scenes.push({
      id: scene.id,
      commandBase: commandBase(
        home.id,
        scene.id,
        versioned,
        scene.revision,
        actions.map((a) => [a.deviceId, a.controller, a.itemId, a.value]),
        security && snapshot.houseSecurity?.revision,
      ),
      name: text(scene.name, scene.id),
      description: text(scene.description),
      appearance: {
        icon: text(scene.appearance?.icon),
        color: text(scene.appearance?.color),
      },
      schedule: { enabled: scene.schedule?.enabled === true },
      writable: valid && control && (admin || (!restricted && (!security || home.securityControl))),
    });
  }
  return {
    online,
    lastSeenAt: text(snapshot.cloud?.lastSeenAt) || null,
    devices,
    plcs,
    scenes,
    ...(includeTiles &&
      record(snapshot.houseSecurity) && {
        houseSecurity: projectSecurity(snapshot.houseSecurity),
      }),
    ...(includeTiles && { pult: projectTemperatureSettings(snapshot.pult) }),
  };
}

/** @brief Check the live service reply against the card even when the cloud overview lags. */
function serviceBinding(config: WireObject, observed: WireObject, bootId: string) {
  if (
    !revision(observed.revision) ||
    config.revision !== observed.revision ||
    config.enabled !== observed.enabled ||
    (config.expectedBootId !== undefined && config.expectedBootId !== bootId)
  )
    stale();
  // Only older hubs omit the boot from GET and accept the revision alone.
  return {
    baseRevision: observed.revision,
    ...(config.expectedBootId !== undefined && { expectedBootId: bootId }),
  };
}

/** @brief Prepare a setpoint change against the observed thermostat revision. */
function thermostatPayload(
  config: WireObject,
  target: WireObject,
  observed: WireObject,
  bootId: string,
  setpointC: number,
) {
  // The service saves the whole module. Preserve every channel and send only configuration fields.
  const binding = serviceBinding(config, observed, bootId);
  if (
    config.enabled !== true ||
    !Array.isArray(config.items) ||
    config.items.length > 16 ||
    config.items.length !== observed.items.length
  )
    stale();
  const ids = new Set();
  const items = config.items.map((item: WireObject) => {
    if (
      !itemId(item?.id) ||
      ids.has(item.id) ||
      typeof item.name !== 'string' ||
      typeof item.meteoId !== 'string' ||
      typeof item.relayId !== 'string' ||
      (item.inputId != null && typeof item.inputId !== 'string') ||
      !['heating', 'cooling'].includes(item.mode) ||
      !Number.isFinite(item.setpointC) ||
      item.setpointC < -55 ||
      item.setpointC > 125 ||
      !Number.isInteger(item.hysteresisC) ||
      item.hysteresisC < 1 ||
      item.hysteresisC > 20
    )
      stale();
    ids.add(item.id);
    if (item.id === target.itemId && item.setpointC !== target.setpointC) stale();
    // Keep the PLC's exact timings, including zero. Older firmware omits these fields.
    const timings: Record<string, number> = {};
    for (const field of ['minOnSeconds', 'minOffSeconds']) {
      const seconds = item[field];
      if (seconds === undefined) continue;
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400) stale();
      timings[field] = seconds;
    }
    return {
      id: item.id,
      name: item.name,
      meteoId: item.meteoId,
      relayId: item.relayId,
      inputId: item.inputId ?? '',
      mode: item.mode,
      hysteresisC: item.hysteresisC,
      ...timings,
      setpointC: item.id === target.itemId ? setpointC : item.setpointC,
    };
  });
  if (!ids.has(target.itemId) || !observed.items.every((item: WireObject) => ids.has(item?.id)))
    stale();
  return { enabled: config.enabled, ...binding, items };
}

/** @brief Normalize a timestamp for history data. */
function timestamp(value: string) {
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value)))
    invalid();
  return new Date(value).toISOString();
}

// Keep the charts' explicit gaps and intervals, without returning arbitrary server fields to IPC.
/** @brief Project history points and intervals used by reports. */
function chartHistory(history: WireObject, channel: Channel) {
  const { period } = history;
  const deviceName = text(history.deviceName, channel.deviceName);
  if (!Array.isArray(history.points)) invalid();
  const points = rows(history.points);
  if (channel.controller === 'meteo') {
    return {
      period,
      deviceName,
      sensorName: text(history.sensorName, channel.name),
      points: points.map((p) => ({
        hour: timestamp(p.hour),
        temperatureC: temperature(p.temperatureC),
        humidityPct: percentage(p.humidityPct),
      })),
    };
  }
  const from = timestamp(history.from),
    to = timestamp(history.to);
  if (from >= to || !Array.isArray(history.intervals)) invalid();
  const intervals = rows(history.intervals);
  const window = { period, deviceName, from, to };
  if (channel.controller === 'thermostats') {
    return {
      ...window,
      thermostatName: text(history.thermostatName, channel.name),
      points: points.map((p) => ({
        at: timestamp(p.at),
        temperatureC: temperature(p.temperatureC),
      })),
      intervals: intervals.map((i) => ({
        from: timestamp(i.from),
        to: timestamp(i.to),
        relayOn: flag(i.relayOn),
        setpointC: inRange(i.setpointC, -55, 125),
      })),
    };
  }
  if (
    !Number.isSafeInteger(history.sampleIntervalMs) ||
    history.sampleIntervalMs < 1 ||
    !Array.isArray(history.circuits)
  )
    invalid();
  return {
    ...window,
    sampleIntervalMs: history.sampleIntervalMs,
    ...(history.demo === true && { demo: true }),
    circuits: rows(history.circuits)
      .filter((c) => itemId(c.id))
      .map((c) => ({ id: c.id, name: text(c.name, c.id) })),
    points: points.map((p) => ({
      at: timestamp(p.at),
      boilerSupplyC: temperature(p.boilerSupplyC),
      boilerReturnC: temperature(p.boilerReturnC),
      pumpSupplyC: temperature(p.pumpSupplyC),
      pumpReturnC: temperature(p.pumpReturnC),
      floor: rows(p.floor)
        .slice(0, 16)
        .filter((zone) => itemId(zone.id))
        .map((zone) => ({ id: zone.id, temperatureC: temperature(zone.temperatureC) })),
    })),
    intervals: intervals.map((i) => ({
      from: timestamp(i.from),
      to: timestamp(i.to),
      boilerOn: flag(i.boilerOn),
      pumpOn: flag(i.pumpOn),
      alarmOn: flag(i.alarmOn),
    })),
  };
}

/** @brief Manage the signed-in Home session, device commands and per-user tile positions. */
class HomeCloud {
  readonly transport: typeof httpsRequest;
  readonly positionDir?: string;
  positionWrites: Promise<void>;
  session?: CloudSession;
  /** @brief Select the request transport and initialize the queue for local tile layout writes. */
  constructor(transport = httpsRequest, userData?: string) {
    this.transport = transport;
    this.positionDir = userData && join(userData, 'tile-positions');
    this.positionWrites = Promise.resolve();
  }

  /** @brief Send an authenticated request and verify its response against the current session. */
  async #request(
    session: CloudSession,
    path: string,
    payload?: WireObject,
    method = payload ? 'POST' : 'GET',
    options?: WireObject,
  ): Promise<WireObject> {
    const portal = options?.portal;
    const camera = portal ? undefined : options;
    const enrolling = path === '/auth/setup' || path === '/invites/accept';
    const login = path === '/auth/login' || (enrolling && !session.cookie),
      logout = path === '/auth/logout',
      changingAccount = path === '/auth/account';
    if (!logout && this.session !== session) expired();
    const headers: Record<string, string> = { Accept: 'application/json', Origin: session.origin };
    if (!login) {
      if (!session.cookie || !session.csrf) expired();
      headers.Cookie = session.cookie;
      if (payload) headers['X-FCPLCN-CSRF'] = session.csrf;
    }
    if (payload) headers['Content-Type'] = 'application/json';
    if (portal?.upload) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-Length'] = String(payload!.byteLength);
    }
    if (portal?.log) headers.Accept = 'text/plain, application/json';
    const media = portal?.stream ? 'text/event-stream' : camera?.media;
    if (media) {
      headers.Accept = media;
      headers['Accept-Encoding'] = 'identity';
    }
    const writing = payload && !login && !logout;
    const savingIllustration = method === 'PATCH' && path.endsWith('/illustration');
    const layout = path.endsWith('/tile-layout');
    let response;
    try {
      const timeout = AbortSignal.timeout(
        portal?.timeout ?? camera?.timeout ?? (logout ? 1500 : writing ? 30000 : 15000),
      );
      const signals = [session.abort.signal, timeout];
      if (options?.signal) signals.push(options.signal);
      response = await this.transport(new URL(session.origin + '/api/v1' + path), {
        method,
        headers,
        body: portal?.upload ? Buffer.from(payload as Uint8Array) : JSON.stringify(payload),
        signal: logout ? timeout : AbortSignal.any(signals),
        ...(media && { media: true }),
        ...(portal?.upload && { progress: options?.progress }),
        ...(portal?.log && { log: true }),
      });
    } catch {
      if (!logout && this.session !== session) expired();
      if (portal && options?.signal?.aborted) throw new ClientError('Запрос отменён.', 'ABORTED');
      if (camera) {
        if (this.session !== session) expired();
        if (camera.signal?.aborted) throw new ClientError('Запрос камеры отменён.', 'ABORTED');
        throw new ClientError('Не удалось получить ответ от камеры. Проверьте связь с хабом.');
      }
      if (savingIllustration) illustrationUnconfirmed();
      if (layout && writing) layoutUnconfirmed();
      if (writing) unconfirmed();
      throw new ClientError(
        'Не удалось подключиться к облаку. Проверьте адрес, сеть и сертификат HTTPS.',
      );
    }
    const superseded = !login && !logout && headers.Cookie !== session.cookie;
    if (media && (response.status !== 200 || this.session !== session || superseded))
      await response.body?.cancel().catch(() => {});
    if (!logout && this.session !== session) expired();
    const { status, data, cookies } = response as Reply;
    if (enrolling && status >= 400 && status !== 401 && status !== 429) {
      if (path === '/auth/setup')
        throw new ClientError(
          'Проверьте код первого запуска и данные владельца. Настройка доступна только для нового облака.',
        );
      throw new ClientError(
        status === 404
          ? 'Приглашение истекло или уже использовано.'
          : status === 409
            ? 'Учётная запись уже есть. Войдите и примите приглашение в профиле.'
            : 'Проверьте приглашение и адрес электронной почты.',
      );
    }
    // A reply from the old cookie must never invalidate a renewed session.
    if (superseded || (session.updatingAccount && !changingAccount && status === 401))
      throw new ClientError('Учётные данные изменились. Обновите страницу.', 'ABORTED');
    if (status === 401) {
      // The service editor has its own PLC login. Its HTTP 401 does not
      // necessarily mean the cloud account has signed out.
      if (portal && path.includes('/service/')) {
        const current = await this.#request(session, '/session');
        if (
          current.authenticated === true &&
          current.user?.id === session.user.id &&
          current.csrfToken === session.csrf
        )
          throw new ClientError('Войдите в контроллер заново.', 'PLC_LOGIN', 401);
      }
      if (login) {
        if (
          typeof data?.error === 'string' &&
          data.error.startsWith('Введите код приложения-аутентификатора')
        )
          throw new ClientError(
            'Введите код приложения-аутентификатора или резервный код.',
            'TOTP_REQUIRED',
          );
        throw new ClientError('Проверьте логин, пароль и код подтверждения.', 'INVALID_LOGIN');
      }
      if (!logout) {
        this.session = undefined;
        session.abort.abort('expired');
      }
      expired();
    }
    if (portal) {
      if (!Number.isInteger(status) || status < 200 || status >= 300) {
        if (status === 403 && !path.startsWith('/auth/') && path !== '/system/update/install')
          deny();
        if (path.includes('/hub/plc-discovery/')) {
          const reason = {
            409: 'Проверьте сеть хаба и повторите поиск ПЛК.',
            422: 'ПЛК отклонил логин или пароль. Проверьте данные веб-панели ПЛК.',
            502: 'ПЛК перестал отвечать. Проверьте подключение и повторите поиск.',
            503: 'Хаб или его служба MQTT недоступны. Проверьте подключение хаба.',
          }[status];
          if (reason) throw new ClientError(reason, 'PORTAL', status);
        }
        const message = {
          400: 'Проверьте введённые данные.',
          403: 'Проверьте текущий пароль и код подтверждения.',
          404: 'Данные не найдены.',
          409: 'Данные изменились. Обновите страницу и повторите действие.',
          413: 'Размер файла или запроса превышает ограничение.',
          429: 'Слишком много запросов. Повторите попытку позже.',
          503: 'Служба временно недоступна. Проверьте подключение.',
        }[status];
        throw new ClientError(message || 'Облако не подтвердило операцию.', 'PORTAL', status);
      }
      if (portal.stream) return response;
      if (!changingAccount) return data;
    }
    if (status === 403) deny();
    if (camera) {
      if (media ? status !== 200 : status < 200 || status >= 300)
        throw new ClientError(cameraError(status), 'CAMERA', status);
      return media ? response : data;
    }
    if (status === 429) throw new ClientError('Слишком много запросов. Повторите попытку позже.');
    if (status === 404 && data?.error === 'Дом не найден') deny();
    if (layout) return layoutReply(status, data as TileLayout, payload as TileLayout | undefined);
    if (savingIllustration) {
      if ([404, 405, 501].includes(status))
        throw new ClientError(
          'Обновите облако, чтобы выбирать изображения домов.',
          'UPDATE_REQUIRED',
        );
      if (status === 400)
        throw new ClientError('Облако не поддерживает это изображение. Проверьте версию облака.');
    }
    if (status === 409) stale();
    if (path.includes('/history?period=') && [404, 503].includes(status))
      throw new ClientError(
        status === 404
          ? 'Для этого графика ещё нет данных в архиве хаба.'
          : 'График временно недоступен. Проверьте подключение хаба и его архив.',
        'HISTORY_UNAVAILABLE',
      );
    if (
      status === 503 &&
      path.endsWith('/hub/overview') &&
      data?.error === 'Хаб ещё не передал состояния'
    )
      throw new ClientError('Хаб ещё не передал данные для этого дома.', 'NO_SNAPSHOT');
    if (status === 503 && !writing)
      throw new ClientError('Нет связи с хабом. Проверьте его подключение.');
    if (status < 200 || status >= 300 || !record(data)) {
      if (savingIllustration) illustrationUnconfirmed();
      if (writing) unconfirmed();
      invalid();
    }
    if (login || changingAccount) {
      const cookie = cookies?.find(
        (row: string) =>
          /^__Host-fcplcn_cloud=[\w-]{43};/.test(row) && /; Secure(?:;|$)/i.test(row),
      );
      if (
        !cookie ||
        data.authenticated !== true ||
        typeof data.csrfToken !== 'string' ||
        !/^[\w-]{43}$/.test(data.csrfToken)
      )
        invalid();
      if (changingAccount) {
        if (data.user?.id !== session.user.id) invalid();
        const user = userView(data.user);
        if (user.isAdmin !== session.user.isAdmin) {
          session.snapshots.clear();
          session.homes = [];
        }
        session.user = user;
        if (payload?.password) session.passwordPrompt = false;
        ++session.accountRevision;
        ++session.homeRevision;
      }
      session.cookie = cookie.split(';')[0];
      session.csrf = data.csrfToken;
      if (changingAccount) session.notifications?.reconnect();
      if (changingAccount) return { authenticated: true, user: session.user };
    }
    return data;
  }

  /** @brief Authenticate a user with the selected cloud. */
  async login(credentials: WireObject) {
    const { origin, username, password, totp } = credentials || {};
    const server = originOf(origin);
    if (
      typeof username !== 'string' ||
      !username.trim() ||
      username.length > 254 ||
      typeof password !== 'string' ||
      Buffer.byteLength(password) > 256 ||
      (totp != null && (typeof totp !== 'string' || totp.length > 64))
    )
      throw new ClientError('Проверьте данные для входа.');
    return this.#authenticate(server, '/auth/login', {
      username: username.trim(),
      password,
      ...(totp?.trim() && { totp: totp.trim() }),
    });
  }

  /** @brief Retrieve public details for a pending home invitation. */
  async invitation(origin: string, token: string) {
    const server = originOf(origin);
    if (
      typeof token !== 'string' ||
      !/^[\w-]{43}$/.test(token) ||
      (this.session && this.session.origin !== server)
    )
      throw new ClientError('Укажите ссылку приглашения в выбранное облако.');
    let response;
    try {
      response = await this.transport(new URL(server + '/api/v1/invites/' + token), {
        method: 'GET',
        headers: { Accept: 'application/json', Origin: server },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new ClientError('Не удалось связаться с облаком.');
    }
    if (!('data' in response) || response.status !== 200 || !text(response.data?.homeName))
      throw new ClientError('Приглашение недействительно или истекло.');
    return {
      homeName: text(response.data.homeName),
      role: text(response.data.role),
      emailRequired: response.data.emailRequired === true,
    };
  }

  /** @brief Accept the invitation or create an account. */
  async enroll(input: WireObject) {
    const { origin, mode, token, setupKey, email, name, password } = input || {};
    const server = originOf(origin);
    const invite = mode === 'invite';
    if (
      invite
        ? typeof token !== 'string' || !/^[\w-]{43}$/.test(token)
        : mode !== 'setup' ||
          typeof setupKey !== 'string' ||
          !setupKey.trim() ||
          setupKey.length > 512
    )
      throw new ClientError('Проверьте код или приглашение.');
    if (this.session) {
      const session = this.session;
      if (
        !invite ||
        server !== session.origin ||
        !session.user ||
        input.existing !== true ||
        session.busy
      )
        deny();
      const release = beginWrite(session, 'command');
      try {
        const { homeId } = await this.#request(session, '/invites/accept', { token });
        const homes = await this.#loadHomes(session);
        return { homeId, user: session.user, homes };
      } finally {
        release();
      }
    }
    if (input.existing) expired();
    if (
      typeof email !== 'string' ||
      email.length > 254 ||
      !email.trim() ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 96 ||
      typeof password !== 'string' ||
      password.length < 10 ||
      Buffer.byteLength(password) > 256
    )
      throw new ClientError('Укажите имя, почту и пароль от 10 символов.');
    return this.#authenticate(server, invite ? '/invites/accept' : '/auth/setup', {
      email: email.trim(),
      name: name.trim(),
      password,
      ...(invite ? { token } : { setupKey: setupKey.trim() }),
    });
  }

  /** @brief Reserve one pending cloud session. */
  #startSession(server: string) {
    if (this.session) throw new ClientError('Завершите текущий сеанс перед новым входом.');
    const session = {
      origin: server,
      abort: new AbortController(),
      snapshots: new Map(),
      homes: [] as Home[],
      homeRevision: 0,
      accountRevision: 0,
    } as CloudSession;
    this.session = session;
    return session;
  }

  /** @brief Load the profile and permissions after successful sign-in. */
  async #authenticate(server: string, path: string, body: WireObject) {
    const session = this.#startSession(server);
    try {
      const result = await this.#request(session, path, body);
      const user = userView(result.user);
      const homes = await this.#loadHomes(session, user);
      if (this.session !== session) expired();
      session.user = user;
      session.notificationSinceUs = result.notificationSinceUs;
      session.passwordPrompt = body.password === '';
      return {
        user,
        homes,
        ...(body.password === '' && { passwordPrompt: true }),
        ...(path === '/invites/accept' && { homeId: result.homeId }),
      };
    } catch (error) {
      if (this.session === session) await this.logout();
      throw error;
    }
  }

  // Only the native login store can supply this credential. Never assume a cached
  // user or any previous permissions until both server checks have succeeded.
  /** @brief Validate a stored session with the configured server. */
  async restore({
    origin,
    cookie,
    csrf,
    userId,
  }: Pick<CloudSession, 'origin' | 'cookie' | 'csrf'> & { userId: string }) {
    if (
      !uuid(userId) ||
      typeof cookie !== 'string' ||
      !/^__Host-fcplcn_cloud=[\w-]{43}$/.test(cookie) ||
      typeof csrf !== 'string' ||
      !/^[\w-]{43}$/.test(csrf)
    )
      expired();
    const session = this.#startSession(originOf(origin));
    session.cookie = cookie;
    session.csrf = csrf;
    try {
      const data = await this.#request(session, '/session');
      const user = this.#sessionUser(session, data, userId);
      const homes = await this.#loadHomes(session, user);
      if (this.session !== session) expired();
      session.user = user;
      session.notificationSinceUs = data.notificationSinceUs;
      return { user, homes };
    } catch (error) {
      // An interrupted check is not an explicit sign-out.
      if (this.session === session) await this.disconnect();
      throw error;
    }
  }

  /** @brief Subscribe to live alerts for the active account. */
  subscribeNotifications(
    onEvent: (data: WireObject) => void,
    onExpired: () => void,
    onUnread: (count: number) => void,
  ) {
    const session = this.session;
    if (!session?.user) expired();
    session.notifications?.stop();
    if (!session.user.notificationsEnabled) return () => {};
    const subscription = watchNotifications(
      session,
      (path: string, signal: AbortSignal, portal: WireObject) =>
        this.#request(session, path, undefined, 'GET', { signal, portal }),
      { onEvent, onExpired, onUnread },
    );
    session.notifications = subscription;
    return () => {
      subscription.stop();
      if (session.notifications === subscription) delete session.notifications;
    };
  }

  /** @brief Cancel local operations while retaining the remote session. */
  disconnect() {
    const session = this.session;
    this.session = undefined;
    session?.abort.abort();
    return this.positionWrites;
  }

  /** @brief Revoke the current cloud session and clear local state. */
  async logout() {
    const session = this.session;
    if (!session) return this.positionWrites;
    const pendingPosition = this.disconnect();
    if (session.cookie) {
      try {
        await this.#request(session, '/auth/logout', {});
      } catch {
        /* Local sign-out must also work offline. */
      }
    }
    await pendingPosition;
  }

  /** @brief Resolve a currently accessible home. */
  #access(homeId: string) {
    const session = this.session;
    if (!session?.user) expired();
    const home = session.homes.find((entry) => entry.id === homeId);
    if (!home) deny();
    return { session, home, base: '/homes/' + home.id + '/hub' };
  }

  /** @brief Rebuild the list of accessible homes from the server. */
  async #loadHomes(session: CloudSession, user = session.user, options?: WireObject) {
    const revision = ++session.homeRevision;
    const { homes } = await this.#request(session, '/homes', undefined, 'GET', options);
    // Discard a delayed refresh if a newer list or a confirmed image has superseded it.
    if (revision !== session.homeRevision) return session.homes;
    if (!Array.isArray(homes)) invalid();
    const list = homes.map((home: Home) => homeView(home, user));
    const byId = new Map(list.map((home: Home) => [home.id, home]));
    if (byId.size !== list.length) invalid();
    for (const previous of session.homes) {
      if (!sameAccess(previous, byId.get(previous.id))) session.snapshots.delete(previous.id);
    }
    session.homes = list;
    return list;
  }

  /** @brief Fetch the homes available to this user. */
  async homes() {
    const session = this.session;
    if (!session?.user) expired();
    return this.#loadHomes(session);
  }

  /** @brief Validate the identity returned by a session refresh. */
  #sessionUser(session: CloudSession, data: WireObject, userId: string) {
    if (this.session !== session) expired();
    if (
      data.authenticated !== true ||
      data.user?.id !== userId ||
      data.csrfToken !== session.csrf
    ) {
      this.session = undefined;
      session.abort.abort('expired');
      expired();
    }
    return userView(data.user);
  }

  /** @brief Refresh profile and home permissions together. */
  async refreshAccount() {
    const session = this.session;
    if (!session?.user) expired();
    // A password change invalidates the old cookie before we receive its replacement.
    if (session.updatingAccount) return { user: session.user, homes: session.homes };
    const revision = ++session.accountRevision;
    // GET /session renews the same cookie on the server. An expired session returns HTTP 200.
    const data = await this.#request(session, '/session');
    if (session.updatingAccount || revision !== session.accountRevision)
      return { user: session.user, homes: session.homes };
    const user = this.#sessionUser(session, data, session.user.id);
    if (user.isAdmin !== session.user.isAdmin) {
      session.snapshots.clear();
      session.homes = [];
    }
    if (!session.user.notificationsEnabled && user.notificationsEnabled)
      session.notificationSinceUs = data.notificationSinceUs;
    session.user = user;
    await this.#loadHomes(session);
    if (this.session !== session) expired();
    return { user: session.user, homes: session.homes };
  }

  // Layout belongs to the member, even for viewers and while the hub is offline.
  /** @brief Load the shared order of dashboard tiles. */
  async tileLayout(homeId: string) {
    const { session, home } = this.#access(homeId);
    const result = await this.#request(session, '/homes/' + home.id + '/tile-layout');
    this.#access(homeId);
    return result;
  }

  /** @brief Store the tile order using its last known revision. */
  async saveTileLayout(homeId: string, layout: WireObject) {
    const { session, home } = this.#access(homeId);
    if (
      !validLayout(layout) ||
      layout.revision === maxLayoutRevision ||
      Object.keys(layout).length !== 2
    )
      throw new ClientError('Проверьте порядок плиток и версию раскладки.', 'INVALID_LAYOUT');
    const result = await this.#request(
      session,
      '/homes/' + home.id + '/tile-layout',
      { order: [...layout.order], revision: layout.revision },
      'PATCH',
    );
    this.#access(homeId);
    return result;
  }

  /** @brief Read the last local page for this home. */
  async tilePosition(homeId: string) {
    const { session, home } = this.#access(homeId);
    if (!this.positionDir) return 0;
    await this.positionWrites;
    let position;
    try {
      position = JSON.parse(await readFile(positionFile(this.positionDir, session, home), 'utf8'));
    } catch {
      // Start at the first tile when this computer has no usable local preference yet.
    }
    if (session !== this.session) expired();
    this.#access(homeId);
    return validPosition(position) ? position : 0;
  }

  /** @brief Persist the local page without changing shared order. */
  async setTilePosition(homeId: string, position: number) {
    const { session, home } = this.#access(homeId);
    if (!validPosition(position))
      throw new ClientError('Некорректная позиция плитки.', 'INVALID_POSITION');
    if (!this.positionDir) throw new ClientError('Локальное хранилище недоступно.');
    const file = positionFile(this.positionDir, session, home);
    // Serialize quick scrolls. A file holds just one integer, never cloud or account details.
    const save = this.positionWrites.then(async () => {
      const temporary = file + '.' + randomUUID();
      try {
        await mkdir(this.positionDir!, { recursive: true, mode: 0o700 });
        await writeFile(temporary, String(position), { flag: 'wx', mode: 0o600 });
        await rename(temporary, file);
      } catch {
        await rm(temporary, { force: true }).catch(() => {});
        throw new ClientError('Не удалось сохранить позицию плитки на этом компьютере.');
      }
    });
    this.positionWrites = save.catch(() => {});
    await save;
  }

  /** @brief Update the home artwork through the cloud. */
  async setIllustration(homeId: string, illustration: string) {
    const { session, home } = this.#access(homeId);
    if (!session.user.isAdmin || !home.canConfigure) deny();
    if (!isIllustration(illustration))
      throw new ClientError('Выберите изображение дома из списка.', 'INVALID_ILLUSTRATION');
    if (session.savingImage) throw new ClientError('Дождитесь сохранения изображения.');
    session.savingImage = true;
    try {
      const result = await this.#request(
        session,
        '/homes/' + home.id + '/illustration',
        { illustration },
        'PATCH',
      );
      const current = this.#access(homeId).home;
      if (!sameAccess(home, current)) deny();
      if (
        result.home?.id !== home.id ||
        result.home.illustration !== illustration ||
        !sameAccess(current, { ...result.home, role: homeRole(result.home, session.user) })
      )
        illustrationUnconfirmed();
      // Only a list refresh may grant permissions or rename a home.
      const updated = { ...current, illustration };
      ++session.homeRevision;
      session.homes = session.homes.map((entry) => (entry.id === home.id ? updated : entry));
      return updated;
    } finally {
      session.savingImage = false;
    }
  }

  /** @brief Load the administrative account list. */
  async users() {
    const session = this.session;
    if (!session?.user) expired();
    if (!session.user.isAdmin) deny();
    const { users, homes } = await this.#request(session, '/admin/users');
    if (!session.user.isAdmin) deny();
    return {
      homes: rows(homes)
        .filter((home) => uuid(home.id))
        .map((home) => ({ id: home.id, name: text(home.name) })),
      users: rows(users).map((user) => {
        const { totpEnabled, ...account } = userView(user);
        return {
          ...account,
          homeIds: Array.isArray(user.homeIds) ? user.homeIds.filter(uuid) : [],
        };
      }),
    };
  }

  /** @brief Read recent events for a home. */
  async events(homeId: string) {
    const { session, home } = this.#access(homeId);
    const { events } = await this.#request(session, '/homes/' + home.id + '/history');
    return rows(events).map((event) => ({
      id: text(event.id),
      at: text(event.at),
      actorName: text(event.actorName),
      operation: text(event.operation),
      target: text(event.target),
      status: text(event.status),
      detail: text(event.detail) || null,
    }));
  }

  /** @brief Fetch the latest hub overview and derive visible channels. */
  async snapshot(homeId: string) {
    const { session, home, base } = this.#access(homeId);
    const slot = beginSnapshot(session, homeId);
    const data = await this.#request(session, base + '/overview');
    if (!sameAccess(home, this.#access(homeId).home)) deny();
    const view = project(data, home, session.user, true);
    slot.data = data;
    return view;
  }

  /** @brief Download an authorized PLC configuration backup. */
  async savePlcBackup(homeId: string, deviceId: string, downloads: string, product: string) {
    if (typeof deviceId !== 'string' || !/^fcplcn-[\w-]{1,96}$/.test(deviceId)) deny();
    const route = '/devices/' + deviceId + '/service/config/backup';
    return this.portal(homeId, 'hub', route, 'GET', undefined, undefined, {
      downloads,
      backup: { deviceId, product },
    });
  }

  /** @brief Route an allowed operation from a scoped administration view. */
  async portal(
    homeId: string,
    scope: string,
    route: string,
    method = 'GET',
    payload?: WireObject,
    signal?: AbortSignal,
    native: WireObject = {},
  ) {
    const session = this.session;
    if (!session?.user) expired();
    const home = homeId ? this.#access(homeId).home : undefined;
    const admin = session.user.isAdmin;
    const request = portalRoute(
      session.user,
      home,
      scope,
      route,
      method,
      payload,
      session.snapshots.get(homeId)?.data,
    );
    if (!request) deny();
    // This private result includes Wi-Fi credentials and the PLC account.
    // Ordinary portal IPC cannot request it, even with owner privileges.
    const backup = request.path.endsWith('/service/config/backup');
    if (backup && !(admin && home?.canConfigure && native.backup)) deny();
    const check = () => {
      if (this.session !== session) expired();
      if (admin !== session.user.isAdmin || (home && !sameAccess(home, this.#access(homeId).home)))
        deny();
      if (signal?.aborted) throw new ClientError('Запрос отменён.', 'ABORTED');
    };
    check();
    const changingAccount = request.path === '/auth/account';
    const writing = method !== 'GET' || request.download || backup;
    // portalRoute has checked this home's role and built the hub path from its membership.
    const closing =
      method === 'POST' &&
      scope === 'hub' &&
      request.path.endsWith('/service/controllers/leaks/valve') &&
      payload?.open === false &&
      itemId(payload.id) &&
      // The embedded PLC editor also sends the displayed boot for the hub to verify.
      Object.keys(payload).every(
        (key) =>
          key === 'id' ||
          key === 'open' ||
          (key === 'expectedBootId' && validBootId(payload.expectedBootId)),
      );
    const release = writing ? beginWrite(session, closing ? 'close' : 'command') : undefined;
    if (changingAccount) session.updatingAccount = true;
    try {
      // If the server replaces the cookie we must consume its reply, even after
      // the settings page unmounts. Logout still cancels the entire session.
      const options = {
        portal: request,
        signal: changingAccount ? undefined : signal,
        progress: native.progress,
      };
      if (request.path === '/homes' && method === 'GET') {
        const homes = await this.#loadHomes(session, session.user, options);
        check();
        return { homes };
      }
      const slot = request.overview ? beginSnapshot(session, homeId) : undefined;
      const result = await this.#request(session, request.path, payload, method, options);
      if (changingAccount) await native.forget?.();
      check();
      if (backup) {
        const { deviceId, product } = native.backup;
        const json = backupJson(result, deviceId, product);
        try {
          return await saveBackup(
            native.downloads,
            deviceId,
            product,
            json,
            session.abort.signal,
            check,
          );
        } catch {
          check();
          throw new ClientError(
            'Не удалось сохранить конфигурацию ПЛК. Проверьте папку загрузок и свободное место.',
          );
        }
      }
      let data;
      try {
        data = portalResult(request, result, session);
      } catch {
        invalid();
      }
      if (slot) slot.data = data;
      if (request.download) {
        try {
          return await saveLog(request.log, data, native.downloads, signal);
        } catch {
          check();
          throw new ClientError('Не удалось сохранить журнал в загрузках.');
        }
      }
      return data;
    } finally {
      if (changingAccount) session.updatingAccount = false;
      release?.();
    }
  }

  /** @brief Check access and perform the selected camera operation. */
  async #camera(
    type: string,
    homeId: string,
    route: string,
    method: string,
    payload?: WireObject,
    signal?: AbortSignal,
  ) {
    const { session, home, base } = this.#access(homeId);
    const request = cameraRoute(type, route, method, payload, home.canConfigure);
    if (!request) deny();
    const check = () => {
      if (this.session !== session) expired();
      if (!sameAccess(home, this.#access(homeId).home)) deny();
      if (signal?.aborted) throw new ClientError('Запрос камеры отменён.', 'ABORTED');
    };
    check();
    const response = await this.#request(session, base + route, payload, method, {
      ...request,
      signal,
    });
    try {
      check();
      if (request.media) return await cameraResponse(request, response, check);
      return cameraResult(request, response, home.canConfigure);
    } catch (error) {
      if (request.media && !response.bodyUsed) await response.body?.cancel().catch(() => {});
      if (error instanceof ClientError) throw error;
      throw new ClientError('Облако вернуло некорректные данные камеры.', 'CAMERA', 502);
    }
  }

  /** @brief Issue a camera API request for the active home. */
  async camera(
    homeId: string,
    route: string,
    method = 'GET',
    payload?: WireObject,
    signal?: AbortSignal,
  ) {
    return this.#camera('json', homeId, route, method, payload, signal);
  }

  /** @brief Retrieve an authorized media stream or segment. */
  async cameraMedia(homeId: string, route: string, signal?: AbortSignal) {
    return this.#camera('hls', homeId, route, 'GET', undefined, signal);
  }

  /** @brief Retrieve a validated camera archive attachment. */
  async cameraDownload(homeId: string, route: string, signal?: AbortSignal) {
    return this.#camera('download', homeId, route, 'GET', undefined, signal);
  }

  /** @brief Read and normalize historical data for a controller. */
  async history(homeId: string, deviceId: string, hours: number | 'day' | 'week') {
    const { session, home, base } = this.#access(homeId);
    const snapshot = session.snapshots.get(homeId)?.data;
    const fullChart = hours === 'day' || hours === 'week';
    if (!snapshot || (!fullChart && ![6, 24, 168].includes(hours))) deny();
    const channel = project(snapshot, home, session.user).devices.find(
      (row) =>
        row.id === deviceId ||
        (row.controller === 'heating' && row.deviceId + '/heating' === deviceId),
    );
    if (
      !channel ||
      (channel.controller !== 'thermostats' &&
        !(fullChart && ['meteo', 'heating'].includes(channel.controller)))
    )
      deny();
    const period = fullChart ? hours : hours === 168 ? 'week' : 'day';
    const tail =
      channel.controller === 'heating' ? 'heating' : channel.controller + '/' + channel.itemId;
    const route = base + '/devices/' + channel.deviceId + '/' + tail + '/history?period=' + period;
    const history = await this.#request(session, route);
    if (history.period !== period) invalid();
    if (fullChart) return chartHistory(history, channel);
    const end = Date.parse(history.to);
    if (!Number.isFinite(end)) invalid();
    const start = end - hours * 3600000;
    const intervals = rows(history.intervals);
    let cursor = 0;
    const points = [];
    for (const point of rows(history.points)) {
      const at = Date.parse(point.at);
      if (!(at >= start && at <= end)) continue;
      while (cursor + 1 < intervals.length && Date.parse(intervals[cursor].to) <= at) ++cursor;
      const interval = intervals[cursor];
      points.push({
        at: new Date(at).toISOString(),
        temperatureC: number(point.temperatureC),
        ...(interval &&
          Date.parse(interval.from) <= at &&
          Date.parse(interval.to) >= at &&
          Number.isFinite(interval.setpointC) && { setpointC: interval.setpointC }),
      });
    }
    return points;
  }

  /** @brief Recheck permissions and live revision before issuing a device action. */
  async command(homeId: string, action: WireObject) {
    const { session, home, base } = this.#access(homeId);
    if (!record(action)) deny();
    const keys = Object.keys(action)
      .filter((key) => key !== 'commandBase')
      .sort()
      .join(',');
    const scene = keys === 'sceneId' && typeof action.sceneId === 'string';
    const valve = keys === 'id,open' && typeof action.open === 'boolean';
    const setting =
      keys === 'id,setpointC' &&
      Number.isFinite(action.setpointC) &&
      action.setpointC >= -55 &&
      action.setpointC <= 125;
    if (
      !scene &&
      !valve &&
      !(setting || (keys === 'id,value' && typeof action.value === 'boolean'))
    )
      deny();
    const closing = valve && !action.open;
    function target(data: WireObject) {
      if (
        !sameAccess(
          home,
          session.homes.find((row: WireObject) => row.id === home.id),
        )
      )
        deny();
      const view = project(data, home, session.user);
      if (scene) {
        const entry = view.scenes.find((row) => row.id === action.sceneId);
        if (!entry?.writable) deny();
        if (entry.commandBase !== action.commandBase) stale();
        const definition = data.scenes.definitions.find((row: WireObject) => row.id === entry.id);
        return { entry, baseRevision: definition.revision };
      }
      const entry = view.devices.find((row) => row.id === action.id);
      if (!entry) deny();
      if (valve) {
        if (entry.controller !== 'leaks' || !(action.open ? entry.canOpen : entry.canClose)) deny();
      } else if (!(setting ? entry.setpointWritable : entry.writable)) deny();
      // The displayed button may predate both the cached snapshot and the preflight request.
      const displayedBase = closing ? entry.closeBase : entry.commandBase;
      if (!displayedBase || displayedBase !== action.commandBase) stale();
      const plc = data.devices.find((row: WireObject) => row.id === entry.deviceId);
      const observed =
        entry.controller === 'heating'
          ? plc.monitoring.heating
          : plc.controllers[entry.controller].data;
      return {
        entry,
        bootId: plc.bootId,
        generation: plc.connectionGeneration,
        observed,
        zone: valve ? rows(observed.items).find((row) => row.id === entry.itemId) : undefined,
        baseRevision: observed.revision,
      };
    }
    const release = beginWrite(session, scene ? 'scene' : closing ? 'close' : 'command');
    try {
      const previous = session.snapshots.get(homeId)?.data;
      if (!previous) stale();
      const before = target(previous);
      // Re-read before sending. Never silently retarget a click after reconnection or edits.
      const current = await this.#request(session, base + '/overview');
      const { entry, bootId, generation, baseRevision, observed, zone } = target(current);
      if (
        before.bootId !== bootId ||
        before.generation !== generation ||
        before.baseRevision !== baseRevision ||
        before.zone?.relayId !== zone?.relayId ||
        // A scene may have opened this same valve, or a sensor may have just gone wet.
        (!closing &&
          'controller' in entry &&
          (!('controller' in before.entry) ||
            before.entry.valveOpen !== entry.valveOpen ||
            before.entry.value !== entry.value ||
            before.entry.setpointC !== entry.setpointC))
      )
        stale();
      if (!('controller' in entry)) {
        const selected = current.scenes.runRevisionVersion === 1 ? baseRevision : undefined;
        await this.#runScene(session, base, entry.id, selected);
      } else {
        const { deviceId, controller, itemId } = entry;
        const device = base + '/devices/' + deviceId;
        if (controller === 'heating') {
          const path = device + '/service/controllers/heating';
          const config = await this.#request(session, path);
          const result = await this.#request(session, path + '/enabled', {
            value: action.value,
            ...serviceBinding(config, observed, bootId),
          });
          const stopped =
            result.boilerActual === false &&
            (result.pumpActual === false || (!observed.pumpAssigned && result.pumpRelayId === ''));
          if (
            result.ok !== true ||
            result.enabled !== action.value ||
            !revision(result.revision) ||
            (result.revision !== baseRevision && result.revision !== baseRevision + 1) ||
            (!action.value && !stopped)
          )
            unconfirmed();
        } else if (valve) {
          const result = await this.#request(
            session,
            device + '/service/controllers/leaks/valve',
            valveCommand(itemId, action.open, baseRevision, bootId, zone?.closeSequence),
          );
          if (
            result.ok !== true ||
            (action.open && result.revision !== baseRevision) ||
            rows(result.items).find((row) => row.id === itemId)?.valveOpen !== action.open
          )
            unconfirmed();
        } else if (setting) {
          const path = device + '/service/controllers/thermostats';
          const config = await this.#request(session, path);
          const body = thermostatPayload(config, entry, observed, bootId, action.setpointC);
          const result = await this.#request(session, path, body);
          if (
            result.ok !== true ||
            rows(result.items).find((row) => row.id === itemId)?.setpointC !== action.setpointC
          )
            unconfirmed();
        } else {
          const body: WireObject = { controller, itemId, value: action.value };
          if (switches.has(controller) || observed.commandRevisionVersion === 1)
            body.target = {
              bootId,
              baseRevision,
              ...(controller === 'security' && { connectionGeneration: generation }),
            };
          const result = await this.#request(session, device + '/commands', body);
          if (result.status === 'rejected')
            throw new ClientError('Контроллер отклонил команду.', 'REJECTED');
          if (
            result.status !== 'applied' ||
            result.deviceId !== deviceId ||
            result.itemId !== itemId ||
            result.controller !== controller ||
            result.value !== action.value
          )
            unconfirmed();
        }
      }
      return { status: 'applied' };
    } finally {
      release();
    }
  }

  /** @brief Start a scenario and await its terminal status. */
  async #runScene(session: CloudSession, base: string, sceneId: string, baseRevision?: number) {
    const payload = baseRevision === undefined ? {} : { baseRevision };
    let run = await this.#request(session, base + '/scenes/' + sceneId + '/run', payload);
    if (!text(run.id) || run.sceneId !== sceneId) unconfirmed();
    const id = run.id;
    const until = Date.now() + 25000;
    while (run?.status === 'running' && Date.now() < until) {
      await wait(600);
      const data = await this.#request(session, base + '/scenes');
      run = [data.activeRun, ...rows(data.runs)].find(
        (row) => row?.id === id && row.sceneId === sceneId,
      );
    }
    if (['empty', 'partial', 'failed', 'completed'].includes(run?.status)) {
      // Older hubs returned 'empty' when every guard was skipped or no PLC was registered.
      const results = rows(run.results);
      const issue = missingHouseSecurity(sceneId, results);
      if (issue) throw new ClientError(issue, 'UNCONFIRMED');
      // Older hubs can report completed or empty even when an explicit action was skipped.
      // Disabled devices discovered automatically by a house mode are optional.
      const skipped = results.filter((r) => r.source === 'configured' && r.status === 'skipped');
      if (skipped.length) {
        const partial = run.status === 'partial' || results.some((r) => r.status === 'applied');
        const summary = partial ? 'Сценарий выполнен частично.' : 'Сценарий не выполнен.';
        const guard = skipped.find((r) => r.controller === 'security');
        const detail = !guard
          ? 'Проверьте устройства.'
          : guard.value
            ? 'Постановка на охрану не подтверждена.'
            : 'Снятие с охраны не подтверждено.';
        throw new ClientError(summary + ' ' + detail, 'UNCONFIRMED');
      }
      const security = houseSecurityAction(sceneId);
      if (security) {
        const guards = results.filter((r) => r.controller === 'security' && r.status !== 'skipped');
        if (
          guards.some(
            (r) =>
              r.status !== 'applied' || r.itemId !== security.itemId || r.value !== security.value,
          )
        )
          throw new ClientError(
            security.value
              ? 'Не все ПЛК подтвердили постановку на охрану.'
              : 'Не все ПЛК подтвердили снятие с охраны.',
            'UNCONFIRMED',
          );
      }
    }
    if (run?.status === 'empty') throw new ClientError('В сценарии пока нет действий.');
    if (run?.status === 'partial')
      throw new ClientError('Сценарий выполнен частично. Проверьте устройства.');
    if (run?.status === 'failed') throw new ClientError('Не удалось выполнить сценарий.');
    if (run?.status !== 'completed') unconfirmed();
  }
}

export type Cloud = HomeCloud;
const api = { HomeCloud, ClientError, illustrations, originOf };
export type CloudAPI = typeof api;
module.exports = api;
