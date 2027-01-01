/**
 * @file board_profiles_mock.cts
 * @brief Resolve trusted canonical board identities and their explicit legacy aliases.
 */
'use strict';
import type { SimRecord } from './model.ts';
const canonicalBoardId = 'fcplcn-161608-1v0';
const legacyBoardId = 'wifi-relay-16-r2-stack';
const eepromBoardId = 'fcplc-080806-3v1';
const kinconyBoardId = 'kincony-b8';
const kinconyB16BoardId = 'kincony-b16';
const waveshareLcd4BoardId = 'waveshare-lcd-4';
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
  writeCycleTimeoutMs: 40,
});
const eepromBoardProfile = Object.freeze({
  boardId: eepromBoardId,
  boardName: 'FCPLC-080806-3v1',
  displayUi: 'none',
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
const kinconySdCard = {
  spiBus: 3,
  csGpio: 9,
  clockGpio: 11,
  mosiGpio: 10,
  misoGpio: 12,
};
const kinconyBoardProfile = Object.freeze({
  boardId: kinconyBoardId,
  boardName: 'KINCONY-B8',
  displayUi: 'oled-boot',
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
    sdCard: { ...kinconySdCard, detectGpio: 5 },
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

const kinconyB16BoardProfile = Object.freeze({
  ...kinconyBoardProfile,
  boardId: kinconyB16BoardId,
  boardName: 'KINCONY-B16',
  pinMap: kinconyBoardProfile.pinMap.filter(({ name }) => name !== 'sd-detect'),
  peripherals: { ...kinconyBoardProfile.peripherals, sdCard: kinconySdCard },
  capabilities: { ...kinconyBoardProfile.capabilities, relays: 16, inputs: 16 },
});

const waveshareLcd4BoardProfile = Object.freeze({
  boardId: waveshareLcd4BoardId,
  boardName: 'WAVESHARE-LCD-4',
  displayUi: 'meteo-dashboard',
  legacyIds: [],
  mcu: 'esp32s3',
  flashBytes: 16 * 1024 * 1024,
  psramBytes: 8 * 1024 * 1024,
  pinMap: [
    ['can-rx / boot', 0, 'input'],
    ['lcd-sda / sd-cmd', 1, 'shared'],
    ['lcd-scl / sd-clk', 2, 'shared'],
    ['sd-d0', 4, 'sdmmc'],
    ['can-tx', 6, 'output'],
    ['i2c-scl', 7, 'i2c'],
    ['i2c-sda', 15, 'i2c'],
    ['power-key-status', 16, 'input'],
    ['usb-dm', 19, 'usb'],
    ['usb-dp', 20, 'usb'],
    ['lcd-hsync', 38, 'rgb'],
    ['lcd-vsync', 39, 'rgb'],
    ['lcd-de', 40, 'rgb'],
    ['lcd-pclk', 41, 'rgb'],
    ['lcd-cs', 42, 'output'],
    ['rs485-rx', 43, 'input'],
    ['rs485-tx', 44, 'output'],
  ].map(([name, gpio, direction]) => ({ name, gpio, direction })),
  peripherals: {
    sdCard: { interface: 'sdmmc', busWidth: 1, clockGpio: 2, commandGpio: 1, dataGpio: 4 },
    lcd: { model: 'ST7701', width: 480, height: 480, pclkGpio: 41 },
    touch: { model: 'GT911', busId: 'board-i2c', address: 0x5d },
    ioHelper: { model: 'CH32V003', busId: 'board-i2c', address: 0x24 },
    imu: { model: 'QMI8658', busId: 'board-i2c', address: 0x6b },
    can: { model: 'TJA1051T/3', txGpio: 6, rxGpio: 0 },
  },
  capabilities: {
    ethernet: false,
    relays: 0,
    inputs: 0,
    i2cBuses: 1,
    sensorPorts: 0,
    analogInputs: 0,
    rs485: true,
    rtc: true,
    stateMemory: false,
    fram: false,
    eeprom: false,
  },
  driversImplemented: {
    ethernet: false,
    relays: false,
    inputs: false,
    leds: false,
    sensorPorts: false,
    rs485: true,
    stateMemory: false,
    fram: false,
    eeprom: false,
  },
});

/** @brief Recognize board IDs that use the KinCony peripheral layout. */
function isKinconyBoardId(id: string) {
  return id === kinconyBoardId || id === kinconyB16BoardId;
}

// Alias resolution is exact and comes only from the selected mock registry.
// Unknown IDs must never be treated as the current board by prefix/name.
/** @brief Translate supported legacy board aliases to canonical profile IDs. */
function normalizeBoardId(id: string, profiles: SimRecord[]) {
  if (typeof id !== 'string') return null;
  const profile =
    profiles.find((profile: SimRecord) => profile.boardId === id) ||
    profiles.find(
      (profile: SimRecord) => Array.isArray(profile.legacyIds) && profile.legacyIds.includes(id),
    );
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
  kinconyB16BoardId,
  kinconyB16BoardProfile,
  waveshareLcd4BoardId,
  waveshareLcd4BoardProfile,
  kinconySensorPorts,
  isKinconyBoardId,
};
