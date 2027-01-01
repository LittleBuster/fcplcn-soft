/**
 * @file backup_mock.cts
 * @brief Validate simulated backup envelopes and migrate supported controller document versions.
 */
'use strict';
import type { SimRecord } from './model.ts';
const {
  validThermostatDurations,
  hasCustomThermostatDurations,
  withoutThermostatDurations,
} = require('./thermostat_policy.cts');
const crypto: typeof import('node:crypto') = require('node:crypto');
const {
  heatingExtensionFields,
  heatingFieldsMatch,
  heatingTimingFields,
  heatingV19Fields,
  usesHeatingExtension,
  usesHeatingV19,
  usesHeatingV21,
  usesHeatingV22,
  usesHeatingV23,
} = require('./heating_mock.cts');
const { emptySecurity } = require('./security_mock.cts');
const { normalizeBoardId, waveshareLcd4BoardId } = require('./board_profiles_mock.cts');
const { usesModbusSensorModel, usesNtc, usesRs485Controls } = require('./meteo_mock.cts');

/** @brief Derive a password verifier for a simulated backup, using the firmware record format. */
function verifier(username: string, password: string) {
  const salt = crypto.randomBytes(16).toString('hex');
  const iterations = 20000;
  return {
    username,
    algorithm: 'PBKDF2-HMAC-SHA256',
    iterations,
    salt,
    hash: crypto
      .pbkdf2Sync(password, Buffer.from(salt, 'hex'), iterations, 32, 'sha256')
      .toString('hex'),
  };
}
/** @brief Compare supplied credentials with the saved verifier without changing the user record. */
function verifyPassword(account: SimRecord, password: string) {
  if (typeof password !== 'string' || Buffer.byteLength(password) > 128 || password.includes('\0'))
    return false;
  const derived = crypto.pbkdf2Sync(
    password,
    Buffer.from(account.salt, 'hex'),
    account.iterations,
    32,
    'sha256',
  );
  return crypto.timingSafeEqual(derived, Buffer.from(account.hash, 'hex'));
}
/** @brief Enforce the byte limit used by the PLC for a bounded UTF-8 field. */
function text(value: unknown, max: number, required = false): value is string {
  return (
    typeof value === 'string' &&
    Buffer.from(value).toString() === value &&
    Buffer.byteLength(value) <= max &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    (!required || Boolean(value.trim()))
  );
}
/** @brief Match a configuration object's keys against its permitted fields. */
function object(value: SimRecord, required: string[], optional: string[] = []) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    required.every((key: string) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}
/** @brief Parse a dotted IPv4 address for subnet comparisons, returning null for invalid input. */
function ipv4(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return null;
  const bytes = value.split('.').map(Number);
  return bytes.every((byte) => byte <= 255)
    ? bytes.reduce((result, byte) => (result * 256 + byte) >>> 0, 0)
    : null;
}
/** @brief Reject noncontiguous masks and addresses reserved for a network or broadcast. */
function subnet(address: string, netmask: string) {
  const ip = ipv4(address);
  const mask = ipv4(netmask);
  if (ip === null || mask === null || !mask) return false;
  const inverse = ~mask >>> 0,
    host = ip & inverse;
  return (
    inverse >= 3 &&
    (inverse & (inverse + 1)) === 0 &&
    ip >>> 24 > 0 &&
    ip >>> 24 < 224 &&
    host !== 0 &&
    host >>> 0 !== inverse
  );
}
/** @brief Validate a host name or numeric endpoint before restoring a network profile. */
function hostname(value: unknown, optional: boolean) {
  return (
    text(value, 253) &&
    (value === ''
      ? optional
      : /^[a-zA-Z0-9.-]+$/.test(value) && !value.startsWith('.') && !value.endsWith('.'))
  );
}
/** @brief Check the allowed Wi-Fi key lengths when restoring wireless settings. */
function wifiPassword(value: unknown) {
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    Buffer.from(value).toString() === value &&
    (value === '' || (Buffer.byteLength(value) >= 8 && Buffer.byteLength(value) <= 63))
  );
}

const emptyDisplaySettings = () => ({ roomSensorId: '', floorSensorId: '' });
const displayFields = Object.keys(emptyDisplaySettings());

/** @brief Merge board-specific assignments, or migrate a complete legacy backup. */
function mergeDisplaySettings(
  current: SimRecord,
  display: SimRecord,
  profiles: SimRecord[],
  complete = false,
) {
  if (!display || typeof display !== 'object' || Array.isArray(display)) return null;
  const legacy = complete && object(display, displayFields);
  const entries = legacy ? [[waveshareLcd4BoardId, display]] : Object.entries(display);
  const result = { ...current };
  for (const [boardId, patch] of entries) {
    if (
      !profiles.some(
        (profile: SimRecord) =>
          profile.boardId === boardId && profile.displayUi === 'meteo-dashboard',
      ) ||
      !(complete ? object(patch, displayFields) : object(patch, [], displayFields)) ||
      !Object.values(patch).every((id) => text(id, 32) && /^[A-Za-z0-9_-]*$/.test(id))
    )
      return null;
    const saved = { ...(current[boardId] || emptyDisplaySettings()), ...patch };
    if (saved.roomSensorId && saved.roomSensorId === saved.floorSensorId) return null;
    if (saved.roomSensorId || saved.floorSensorId) result[boardId] = saved;
    else delete result[boardId];
  }
  return result;
}

/** @brief Check the device, network and clock sections before applying a backup. */
function validSettings(config: SimRecord, profiles: SimRecord[]) {
  if (
    !object(config, ['device', 'hardware', 'wifi', 'ethernet', 'linux', 'time'], ['display']) ||
    ('display' in config && !mergeDisplaySettings({}, config.display, profiles, true)) ||
    !object(config.device, ['name']) ||
    !text(config.device.name, 64, true) ||
    !object(config.hardware, ['boardId']) ||
    !text(config.hardware.boardId, 64, true) ||
    !object(config.wifi, ['enabled', 'ap', 'sta']) ||
    typeof config.wifi.enabled !== 'boolean' ||
    !object(config.wifi.ap, ['enabled', 'ssid', 'password', 'channel', 'ip', 'netmask']) ||
    !object(config.wifi.sta, ['enabled', 'ssid', 'password']) ||
    !object(config.ethernet, ['enabled', 'dhcp', 'ip', 'netmask', 'gateway', 'dns']) ||
    !object(config.linux, ['host', 'port', 'username', 'password']) ||
    !object(config.time, ['timezone', 'ntpEnabled', 'ntpServer'])
  )
    return false;
  const { wifi, ethernet, linux, time } = config;
  if (
    ![wifi.ap.enabled, wifi.sta.enabled, ethernet.enabled, ethernet.dhcp, time.ntpEnabled].every(
      (value) => typeof value === 'boolean',
    )
  )
    return false;
  const ap = wifi.enabled && wifi.ap.enabled,
    sta = wifi.enabled && wifi.sta.enabled;
  if (
    (!ethernet.enabled && !ap && !sta) ||
    !text(wifi.ap.ssid, 32, ap) ||
    !text(wifi.sta.ssid, 32, sta) ||
    !wifiPassword(wifi.ap.password) ||
    !wifiPassword(wifi.sta.password) ||
    !Number.isInteger(wifi.ap.channel) ||
    wifi.ap.channel < 1 ||
    wifi.ap.channel > 11 ||
    !subnet(wifi.ap.ip, wifi.ap.netmask)
  )
    return false;
  if (!['ip', 'netmask', 'gateway', 'dns'].every((key) => typeof ethernet[key] === 'string'))
    return false;
  if (ethernet.enabled && !ethernet.dhcp) {
    if (
      !subnet(ethernet.ip, ethernet.netmask) ||
      ipv4(ethernet.gateway) === null ||
      ipv4(ethernet.dns) === null
    )
      return false;
    const ip = ipv4(ethernet.ip),
      mask = ipv4(ethernet.netmask),
      gateway = ipv4(ethernet.gateway);
    if (gateway === null || mask === null || ip === null) return false;
    if (gateway !== 0 && (gateway & mask) !== (ip & mask)) return false;
    const common = ipv4(wifi.ap.netmask)! & mask;
    if (ap && (ipv4(wifi.ap.ip)! & common) === (ip & common)) return false;
  }
  return (
    hostname(linux.host, true) &&
    Number.isInteger(linux.port) &&
    linux.port >= 1 &&
    linux.port <= 65535 &&
    text(linux.username, 128) &&
    text(linux.password, 128) &&
    text(time.timezone, 96, true) &&
    hostname(time.ntpServer, !time.ntpEnabled)
  );
}

/** @brief Select the oldest portable format able to represent every saved controller setting. */
function backupVersion({ thermostats, heating, power, meteo, buttons, leaks }: SimRecord) {
  if (thermostats.items.some(hasCustomThermostatDurations)) return 24;
  if (usesHeatingV23(heating)) return 23;
  if (usesHeatingV22(heating)) return 22;
  if (usesHeatingV21(heating)) return 21;
  if (power) return 20;
  if (usesHeatingV19(heating)) return 19;
  if (usesHeatingExtension(heating)) return 18;
  if (heating) return 17;
  if (usesRs485Controls(meteo, buttons)) return 16;
  if (meteo.rs485Server || usesModbusSensorModel(meteo)) return 15;
  if (usesNtc(meteo)) return 14;
  if (leaks) return 13;
  if (buttons) return 12;
  return meteo.rs485 ? 11 : 10;
}

/** @brief Keep the v6 migration separate from the identical field names introduced in v24. */
function validBackupThermostats(module: SimRecord, version: number) {
  if (!object(module, ['enabled', 'items']) || !Array.isArray(module.items)) return false;
  const timed = version === 6 || version === 24;
  const fields = [
    'id',
    'name',
    'meteoId',
    'relayId',
    'mode',
    'setpointC',
    'hysteresisC',
    ...(version >= 5 ? ['inputId', 'enabled'] : []),
    ...(timed ? ['minOnSeconds', 'minOffSeconds'] : []),
  ];
  return (
    module.items.every(
      (item: SimRecord) => object(item, fields) && (!timed || validThermostatDurations(item, true)),
    ) &&
    (version !== 24 || module.items.some(hasCustomThermostatDurations))
  );
}

/** @brief Expand older backup versions with the same default module/mode migration as firmware. */
function backupControllers(document: SimRecord) {
  return {
    ...(document.version >= 17 && document.controllers.heating
      ? { heating: document.controllers.heating }
      : {}),
    ...(document.version >= 20 && Object.hasOwn(document.controllers, 'power')
      ? { power: document.controllers.power }
      : {}),
    ...(document.version >= 12 && document.controllers.buttons
      ? { buttons: document.controllers.buttons }
      : {}),
    ...(document.version >= 13 && document.controllers.leaks
      ? { leaks: document.controllers.leaks }
      : {}),
    irrigation:
      document.version >= 10 ? document.controllers.irrigation : { enabled: false, items: [] },
    tanks: document.version >= 9 ? document.controllers.tanks : { enabled: false, items: [] },
    sockets: document.controllers.sockets,
    lights: document.version >= 2 ? document.controllers.lights : { enabled: false, items: [] },
    meteo: document.version >= 3 ? document.controllers.meteo : { enabled: false, items: [] },
    thermostats:
      document.version >= 4
        ? {
            ...document.controllers.thermostats,
            items: document.controllers.thermostats.items.map((item: SimRecord) => ({
              ...(document.version === 6 ||
              (document.version === 24 && !hasCustomThermostatDurations(item))
                ? withoutThermostatDurations(item)
                : item),
              ...(document.version === 4 ? { inputId: '', enabled: true } : {}),
            })),
          }
        : { enabled: false, items: [] },
    security:
      document.version >= 8
        ? document.controllers.security
        : Object.fromEntries(Object.entries(emptySecurity()).filter(([key]) => key !== 'revision')),
  };
}
/** @brief Validate the whole simulated restore before staging any settings or account changes. */
function validateBackup(
  document: SimRecord,
  activeBoardId: string,
  controllers: SimRecord,
  profiles: SimRecord[],
) {
  if (
    !object(
      document,
      ['format', 'version', 'product', 'boardId', 'config', 'user', 'controllers'],
      ['sourceDeviceId'],
    ) ||
    document.format !== 'fcplcn-config' ||
    !Number.isInteger(document.version) ||
    document.version < 1 ||
    document.version > 24 ||
    document.product !== 'FCPLCn'
  ) {
    return { status: 400, error: 'Неподдерживаемый формат резервной копии' };
  }
  if (
    normalizeBoardId(document.boardId, profiles) !== activeBoardId ||
    normalizeBoardId(document.config?.hardware?.boardId, profiles) !== activeBoardId
  )
    return { status: 409, error: 'Профиль резервной копии не совпадает с активной платой' };
  const meteo = document.controllers?.meteo;
  const heating = document.controllers?.heating;
  const guard = heating?.boilerProtection;
  const heatingFields = usesHeatingV19(heating)
    ? heatingV19Fields
    : usesHeatingExtension(heating)
      ? heatingExtensionFields
      : [];
  const hasModbus =
    Array.isArray(meteo?.items) &&
    meteo.items.some((item: SimRecord) => item?.sensorType === 'modbus_rtu');
  if (
    !validSettings(document.config, profiles) ||
    (document.version < 17 &&
      (document.version === 16) !== usesRs485Controls(meteo, document.controllers?.buttons)) ||
    (document.version < 14 && usesNtc(meteo)) ||
    (document.version < 15 && usesModbusSensorModel(meteo)) ||
    (document.version === 15 && !meteo?.rs485Server && !usesModbusSensorModel(meteo)) ||
    !object(
      document.controllers,
      document.version === 1
        ? ['sockets']
        : document.version === 2
          ? ['sockets', 'lights']
          : document.version === 3
            ? ['sockets', 'lights', 'meteo']
            : document.version >= 10
              ? [
                  'sockets',
                  'lights',
                  'meteo',
                  'thermostats',
                  'security',
                  'tanks',
                  'irrigation',
                  ...(document.version === 12 ? ['buttons'] : []),
                  ...(document.version === 13 ? ['leaks'] : []),
                  ...(document.version >= 17 && document.version !== 20 && document.version < 24
                    ? ['heating']
                    : []),
                  ...(document.version === 20 ? ['power'] : []),
                ]
              : document.version >= 9
                ? ['sockets', 'lights', 'meteo', 'thermostats', 'security', 'tanks']
                : document.version >= 8
                  ? ['sockets', 'lights', 'meteo', 'thermostats', 'security']
                  : ['sockets', 'lights', 'meteo', 'thermostats'],
      document.version === 24
        ? ['buttons', 'leaks', 'heating', 'power']
        : document.version === 20
          ? ['buttons', 'leaks', 'heating']
          : document.version >= 21
            ? ['buttons', 'leaks', 'power']
            : document.version >= 14
              ? ['buttons', 'leaks']
              : document.version === 13
                ? ['buttons']
                : [],
    ) ||
    (document.version === 17 && !heatingFieldsMatch(document.controllers.heating, [], [])) ||
    (document.version === 18 &&
      (!heatingFieldsMatch(document.controllers.heating, heatingExtensionFields, []) ||
        !usesHeatingExtension(document.controllers.heating))) ||
    (document.version === 19 &&
      (!heatingFieldsMatch(document.controllers.heating, heatingV19Fields, []) ||
        !usesHeatingV19(document.controllers.heating))) ||
    (document.version === 20 &&
      Object.hasOwn(document.controllers, 'heating') &&
      !heatingFieldsMatch(heating, heatingFields, [])) ||
    (document.version < 21 && guard && Object.hasOwn(guard, 'powerLineId')) ||
    (document.version === 21 &&
      (!heatingFieldsMatch(heating, heatingV19Fields, []) || !usesHeatingV21(heating))) ||
    (document.version === 22 &&
      (!heatingFieldsMatch(heating, [...heatingFields, ...heatingTimingFields], []) ||
        !usesHeatingV22(heating) ||
        (guard && Object.hasOwn(guard, 'powerLineId') && !usesHeatingV21(heating)))) ||
    ((document.version === 23 ||
      (document.version === 24 && Object.hasOwn(document.controllers, 'heating'))) &&
      ((document.version === 23 && !usesHeatingV23(heating)) ||
        !heatingFieldsMatch(
          heating,
          [
            ...heatingFields,
            ...(usesHeatingV22(heating) ? heatingTimingFields : []),
            ...(usesHeatingV23(heating) ? ['floorProbes'] : []),
          ],
          [],
        ) ||
        (guard && Object.hasOwn(guard, 'powerLineId') && !usesHeatingV21(heating)))) ||
    (document.version === 11
      ? !object(meteo, ['enabled', 'items', 'rs485'])
      : document.version >= 12
        ? !object(
            meteo,
            ['enabled', 'items'],
            document.version >= 15 ? ['rs485', 'rs485Server'] : ['rs485'],
          ) ||
          (hasModbus && !meteo.rs485)
        : meteo?.rs485 !== undefined || hasModbus) ||
    (document.version >= 4 &&
      !validBackupThermostats(document.controllers.thermostats, document.version)) ||
    controllers.validateRestore(backupControllers(document))
  ) {
    return { status: 400, error: 'Резервная копия содержит неполные или некорректные настройки' };
  }
  const user = document.user;
  if (
    !object(user, ['username', 'algorithm', 'iterations', 'salt', 'hash']) ||
    !text(user.username, 64, true) ||
    user.algorithm !== 'PBKDF2-HMAC-SHA256' ||
    !Number.isInteger(user.iterations) ||
    user.iterations < 20000 ||
    user.iterations > 1000000 ||
    typeof user.salt !== 'string' ||
    !/^[0-9a-fA-F]{32}$/.test(user.salt) ||
    typeof user.hash !== 'string' ||
    !/^[0-9a-fA-F]{64}$/.test(user.hash) ||
    ('sourceDeviceId' in document && !text(document.sourceDeviceId, 128, true))
  )
    return { status: 400, error: 'Некорректная учётная запись в резервной копии' };
  return null;
}
module.exports = {
  verifier,
  verifyPassword,
  validateBackup,
  backupVersion,
  backupControllers,
  mergeDisplaySettings,
  text,
};
