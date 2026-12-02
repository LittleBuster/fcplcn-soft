/**
 * @file board_profiles_mock.cjs
 * @brief Resolve trusted canonical board identities and their explicit legacy aliases.
 */
'use strict';
const canonicalBoardId = 'fcplcn-161608-1v0';
const legacyBoardId = 'wifi-relay-16-r2-stack';
const eepromBoardId = 'fcplc-080806-3v1';
const kinconyBoardId = 'kincony-b8';
const framProfile = Object.freeze({
  model: 'FM24CL64B-GTR',
  i2cBus: 'io-expanders',
  address: 0x50,
  capacityBytes: 8192,
});

const eepromProfile = Object.freeze({
  type: 'eeprom',
  model: '24LC512-I/SM',
  i2cBus: 'io-expanders',
  address: 0x50,
  capacityBytes: 65536,
  pageSizeBytes: 128,
  writeCycleTimeoutMs: 10,
});
const eepromBoardProfile = Object.freeze({
  boardId: eepromBoardId,
  boardName: 'FCPLC-080806-3v1',
  legacyIds: [],
  mcu: 'esp32s3',
  flashBytes: 16 * 1024 * 1024,
  psramBytes: 8 * 1024 * 1024,
  stateMemory: eepromProfile,
  peripherals: { sdCard: { spiBus: 2, csGpio: 14, clockGpio: 13, mosiGpio: 11, misoGpio: 12 } },
  capabilities: {
    ethernet: false,
    relays: 8,
    inputs: 8,
    i2cBuses: 2,
    sensorPorts: 8,
    analogInputs: 0,
    rs485: false,
    stateMemory: true,
    fram: false,
    eeprom: true,
  },
  driversImplemented: {
    ethernet: false,
    relays: true,
    inputs: true,
    leds: true,
    sensorPorts: true,
    rs485: false,
    stateMemory: true,
    fram: false,
    eeprom: true,
  },
});

const kinconySensorPorts = [
  { id: 'sens-0/1', gpio: 47 },
  { id: 'sens-0/2', gpio: 48 },
  { id: 'sens-0/3', gpio: 7 },
  { id: 'sens-0/4', gpio: 40 },
  { id: 'sens-ext-0/1', gpio: 13 },
  { id: 'sens-ext-0/2', gpio: 14 },
  { id: 'sens-ext-0/3', gpio: 21 },
];
const kinconyBoardProfile = Object.freeze({
  boardId: kinconyBoardId,
  boardName: 'KINCONY-B8',
  legacyIds: [],
  mcu: 'esp32s3',
  flashBytes: 16 * 1024 * 1024,
  psramBytes: 8 * 1024 * 1024,
  stateMemory: {
    type: 'eeprom',
    model: '24C02',
    bus: 'board-i2c',
    i2cBus: 'board-i2c',
    address: 0x50,
    capacityBytes: 256,
    pageSizeBytes: 8,
    writeCycleTimeoutMs: 10,
  },
  pinMap: [
    ['boot', 0, 'input'],
    ['i2c-sda', 8, 'i2c'],
    ['i2c-scl', 18, 'i2c'],
    ['eth-cs', 42, 'output'],
    ['eth-sck', 1, 'spi'],
    ['eth-mosi', 2, 'spi'],
    ['eth-miso', 41, 'spi'],
    ['eth-int', 43, 'input'],
    ['eth-reset', 44, 'output'],
    ['rs485-tx', 39, 'uart'],
    ['rs485-rx', 38, 'input'],
    ['sd-cs', 9, 'output'],
    ['sd-sck', 11, 'spi'],
    ['sd-mosi', 10, 'spi'],
    ['sd-miso', 12, 'spi'],
    ['sd-detect', 5, 'input'],
    ...kinconySensorPorts.map(({ id, gpio }) => [id, gpio, 'open-drain']),
    ['usb-dm', 19, 'usb'],
    ['usb-dp', 20, 'usb'],
  ].map(([name, gpio, direction]) => ({ name, gpio, direction })),
  peripherals: {
    eeprom: { model: '24C02', i2cBus: 'board-i2c', address: 0x50, capacityBytes: 256 },
    oled: { model: 'SSD1306', i2cBus: 'board-i2c', address: 0x3c, width: 128, height: 64 },
    adc: {
      model: 'ADS1115',
      i2cBus: 'board-i2c',
      address: 0x48,
      inputs: [
        { id: 'sensA-0/1', channel: 1, type: 'voltage', min: 0, max: 5, unit: 'V' },
        { id: 'sensA-0/2', channel: 2, type: 'voltage', min: 0, max: 5, unit: 'V' },
        { id: 'sensA-0/3', channel: 3, type: 'current', min: 4, max: 20, unit: 'mA' },
        { id: 'sensA-0/4', channel: 4, type: 'current', min: 4, max: 20, unit: 'mA' },
      ],
    },
    sdCard: {
      spiBus: 3,
      csGpio: 9,
      clockGpio: 11,
      mosiGpio: 10,
      misoGpio: 12,
      detectGpio: 5,
    },
  },
  capabilities: {
    ethernet: true,
    relays: 8,
    inputs: 8,
    i2cBuses: 1,
    sensorPorts: kinconySensorPorts.length,
    analogInputs: 4,
    rs485: true,
    rtc: true,
    stateMemory: true,
    fram: false,
    eeprom: true,
  },
  driversImplemented: {
    ethernet: true,
    relays: true,
    inputs: true,
    leds: false,
    sensorPorts: true,
    rs485: true,
    stateMemory: true,
    fram: false,
    eeprom: true,
  },
});

// Alias resolution is exact and comes only from the selected mock registry.
// Unknown IDs must never be treated as the current board by prefix/name.
function normalizeBoardId(id, profiles) {
  if (typeof id !== 'string') return null;
  const profile =
    profiles.find((profile) => profile.boardId === id) ||
    profiles.find((profile) => Array.isArray(profile.legacyIds) && profile.legacyIds.includes(id));
  return profile?.boardId || null;
}
module.exports = {
  canonicalBoardId,
  legacyBoardId,
  eepromBoardId,
  normalizeBoardId,
  framProfile,
  eepromProfile,
  eepromBoardProfile,
  kinconyBoardId,
  kinconyBoardProfile,
  kinconySensorPorts,
};
