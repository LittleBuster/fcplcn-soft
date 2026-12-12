/**
 * @file hardware_mock.cjs
 * @brief Model virtual hardware readings and injectable I/O failures without GPIO access.
 */
'use strict';
const {
  framProfile,
  eepromBoardId,
  isKinconyBoardId,
  kinconyB16BoardId,
  kinconySensorPorts,
  waveshareLcd4BoardId,
} = require('./board_profiles_mock.cjs');

const absentSdCard = {
  state: 'absent',
  present: false,
  totalBytes: null,
  freeBytes: null,
  error: '',
};
const sdPresenceByState = {
  absent: [false],
  checking: [null],
  mounting: [true],
  mounted: [true],
  error: [true, null],
};

// RAM-only hardware demo. It never opens serial, I2C, GPIO or network devices.
/** @brief Create isolated virtual ports with explicit read/write fault injection. */
function createHardwareMock({ interactive, unixTime, localTime, profile = () => ({}) }) {
  const relayValues = Array(16).fill(false);
  const faults = {
    poll: '',
    relayWrite: '',
    relays: '',
    inputs: '',
    analog: '',
    rtc: '',
    fram: '',
    getDelayMs: 0,
    relayDelayMs: 0,
  };
  const currentSensorGpios = [39, 40, 17, 18, 1, 2, 38, 44];
  const channelCount = (relay) => profile()?.capabilities?.[relay ? 'relays' : 'inputs'] ?? 16;
  const startedAt = Date.now();
  let inputOverride;
  let analogOverride;
  const sdCards = new Map();
  const inputLocks = new Map();
  let scanStartedAt = 0;
  let scanCompleted = false;
  let getRequests = 0;
  let relayRequests = 0;
  let scanRequests = 0;
  let activeRequests = 0;
  let maxActiveRequests = 0;
  let stateStorageSource = () => ({});
  let stateStorageSignature = '';
  let stateStorageGeneration = 0;
  const currentPinMap = [
    ['boot', 0, 'input'],
    ['i2c-sda', 4, 'i2c'],
    ['i2c-scl', 5, 'i2c'],
    ['i2c-ext-sda', 41, 'i2c'],
    ['i2c-ext-scl', 42, 'i2c'],
    ['rtc-sda', 4, 'i2c'],
    ['rtc-scl', 5, 'i2c'],
    ['mcp-reset', 6, 'output'],
    ['rs485-tx', 8, 'uart'],
    ['rs485-rx', 47, 'input'],
    ['rs485-dir', 48, 'output'],
    ['eth-cs', 9, 'output'],
    ['eth-sck', 10, 'spi'],
    ['eth-mosi', 11, 'spi'],
    ['eth-miso', 12, 'spi'],
    ['eth-int', 13, 'input'],
    ['eth-reset', 14, 'output'],
    ['led-net', 7, 'output'],
    ['led-status', 15, 'output'],
    ['led-alarm', 16, 'output'],
    ...currentSensorGpios.map((gpio, i) => [`sens-0/${i + 1}`, gpio, 'open-drain']),
    ['usb-dm', 19, 'usb'],
    ['usb-dp', 20, 'usb'],
    ['usb-vbus', 21, 'input'],
  ].map(([name, gpio, direction]) => ({ name, gpio, direction }));
  const eepromSensorGpios = [15, 16, 17, 18, 8, 9, 47, 48];
  const eepromPinMap = [
    ['boot', 0, 'input'],
    ['i2c-sda', 2, 'i2c'],
    ['i2c-scl', 1, 'i2c'],
    ['i2c-ext-sda', 6, 'i2c'],
    ['i2c-ext-scl', 7, 'i2c'],
    ['rtc-sda', 2, 'i2c'],
    ['rtc-scl', 1, 'i2c'],
    ['eeprom-sda', 2, 'i2c'],
    ['eeprom-scl', 1, 'i2c'],
    ['led-status', 39, 'output'],
    ['buzzer', 38, 'output'],
    ['sd-cs', 14, 'output'],
    ['spi-mosi', 11, 'spi'],
    ['spi-miso', 12, 'spi'],
    ['spi-sck', 13, 'spi'],
    ['uart1-rx', 4, 'input'],
    ['uart1-tx', 5, 'uart'],
    ...eepromSensorGpios.map((gpio, i) => [`sens-0/${i + 1}`, gpio, 'open-drain']),
    ['onewire-security', 47, 'open-drain'],
    ['onewire-temperature', 48, 'open-drain'],
    ['usb-dm', 19, 'usb'],
    ['usb-dp', 20, 'usb'],
  ].map(([name, gpio, direction]) => ({ name, gpio, direction }));
  const delay = (ms) =>
    new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(Number(ms) || 0, 0), 3000)));
  /** @brief Report the active profile memory and saved states without accessing a device. */
  function stateStorageSnapshot() {
    const activeProfile = profile();
    if (activeProfile?.capabilities?.stateMemory === false)
      return {
        type: 'none',
        model: '',
        available: false,
        valid: false,
        lastError: 0,
        generation: 0,
        busId: '',
        address: 0,
        capacityBytes: 0,
        reservedBytes: 0,
        usedBytes: 0,
        freeBytes: 0,
        payloadBytes: 0,
        error: '',
      };
    const settings = stateStorageSource();
    const memory = activeProfile?.stateMemory || framProfile;
    const type = memory.type === 'eeprom' ? 'EEPROM' : 'FRAM';
    const signature = JSON.stringify(settings);
    if (signature !== stateStorageSignature) {
      stateStorageSignature = signature;
      stateStorageGeneration++;
    }
    const available = !faults.fram || faults.fram === 'corrupt';
    const valid = available && !faults.fram;
    const reservedBytes = Math.min(512, memory.capacityBytes);
    let payloadBytes =
      9 +
      ['sockets', 'lights', 'thermostats', 'tanks', 'irrigation'].reduce(
        (total, id) => total + Math.ceil((settings[id]?.items.length ?? 0) / 8),
        0,
      );
    const leaks = settings.leaks;
    if (leaks && (leaks.enabled || leaks.items.length || leaks.revision > 1))
      payloadBytes +=
        1 +
        leaks.items.reduce((total, { sensors }) => total + 1 + Math.ceil(sensors.length / 8), 0);
    return {
      ...memory,
      type,
      available,
      valid,
      simulated: true,
      lastError: valid ? 0 : available ? 0x108 : 0x107,
      generation: valid ? stateStorageGeneration : 0,
      reservedBytes,
      usedBytes: reservedBytes,
      freeBytes: memory.capacityBytes - reservedBytes,
      payloadBytes: valid ? payloadBytes : 0,
      error: valid
        ? ''
        : available
          ? `Сохранённые состояния ${type} повреждены`
          : faults.fram === 'missing'
            ? `Нет связи с ${type}`
            : faults.fram,
    };
  }
  function analogSnapshot(activeProfile, updatedAtMs) {
    const analogChannels = activeProfile?.peripherals?.adc?.inputs || [];
    const demoAnalogValues = [2.41, 4.52, 8.35, 12.42];
    const analogVariation = interactive ? (Math.floor(updatedAtMs / 1000) % 4) * 0.02 : 0;
    return analogChannels.map(({ id }, index) => {
      const stale = faults.analog === 'stale';
      const valid = !faults.analog || stale;
      return {
        id,
        value: valid
          ? (analogOverride?.[index] ?? demoAnalogValues[index] + analogVariation)
          : null,
        valid,
        fresh: !faults.analog,
        error: valid ? (stale ? 0x107 : 0) : 0x105,
      };
    });
  }
  function snapshot() {
    const activeProfile = profile();
    const eepromBoard = activeProfile?.boardId === eepromBoardId;
    const kinconyBoard = isKinconyBoardId(activeProfile?.boardId);
    const kinconyB16 = activeProfile?.boardId === kinconyB16BoardId;
    const waveshareBoard = activeProfile?.boardId === waveshareLcd4BoardId;
    const sensorPorts = kinconyBoard
      ? kinconySensorPorts
      : (eepromBoard ? eepromSensorGpios : currentSensorGpios)
          .slice(0, activeProfile?.capabilities?.sensorPorts ?? 8)
          .map((gpio, i) => ({ id: `sens-0/${i + 1}`, gpio }));
    const pinMap = activeProfile?.pinMap ?? (eepromBoard ? eepromPinMap : currentPinMap);
    const scanning = scanStartedAt !== 0 && Date.now() - scanStartedAt < 200;
    if (scanStartedAt && !scanning) scanCompleted = true;
    const updatedAtMs = Date.now() - startedAt;
    const analogInputs = analogSnapshot(activeProfile, updatedAtMs);
    const inputs =
      inputOverride ||
      Array.from({ length: channelCount(false) }, (_, i) =>
        Boolean((i + (interactive ? Math.floor(updatedAtMs / 5000) : 0)) % 2),
      );
    for (const [index, value] of inputLocks) inputs[index] = value;
    const channels = (values, relay) =>
      values.map((value, i) => ({
        id: `${relay ? 'rly' : 'in'}-0/${i + 1}`,
        value: faults[relay ? 'relays' : 'inputs'] ? null : value,
        level: faults[relay ? 'relays' : 'inputs'] ? null : kinconyBoard && relay ? !value : value,
        active: faults[relay ? 'relays' : 'inputs'] ? null : relay || eepromBoard ? value : !value,
        activeHigh: !kinconyBoard && (relay || eepromBoard),
        valid: !faults[relay ? 'relays' : 'inputs'],
        expander: kinconyBoard ? 'PCF8575' : eepromBoard ? 'U1' : i < 8 ? 'U5' : 'U6',
        address: kinconyBoard ? (kinconyB16 && !relay ? 0x24 : 0x22) : i < 8 ? 0x20 : 0x21,
        pin: kinconyBoard
          ? i + (relay && !kinconyB16 ? 8 : 0)
          : relay
            ? i % 8 === 7
              ? 15
              : eepromBoard
                ? 7 - i
                : (i % 8) + 1
            : i % 8 === 7
              ? 0
              : (i % 8) + 8,
        error: faults[relay ? 'relays' : 'inputs'] || null,
        updatedAtMs,
      }));
    const rtcValid = !faults.rtc;
    const internalBusId = kinconyBoard || waveshareBoard ? 'board-i2c' : 'io-expanders';
    const rtcModel = waveshareBoard ? 'PCF85063ATL' : kinconyBoard ? 'DS3231' : 'DS3231MZ+';
    const rtcAddress = waveshareBoard ? 0x51 : 0x68;
    const stateMemoryAddress = !faults.fram || faults.fram === 'corrupt' ? [0x50] : [];
    const bus = (id, sdaGpio, sclGpio, addresses) => ({
      id,
      sdaGpio,
      sclGpio,
      ready: true,
      scanning,
      addresses: scanCompleted ? addresses : [],
      error: null,
      updatedAtMs: scanCompleted ? updatedAtMs : null,
    });
    return {
      initialized: true,
      error: null,
      simulated: true,
      flash: {
        totalBytes: 16 * 1024 ** 2,
        imageBytes: 2653296,
        appPartitionBytes: 6 * 1024 ** 2,
        appPartitionLabel: 'ota_0',
      },
      relays: channels(relayValues.slice(0, channelCount(true)), true),
      inputs: channels(inputs, false),
      ...(analogInputs.length && faults.analog !== 'legacy' ? { analogInputs } : {}),
      i2c: waveshareBoard
        ? [bus(internalBusId, 15, 7, [0x24, rtcAddress, 0x5d, 0x6b])]
        : kinconyBoard
          ? [
              bus(internalBusId, 8, 18, [
                0x22,
                ...(kinconyB16 ? [0x24] : []),
                0x3c,
                ...(faults.analog === 'missing' ? [] : [0x48]),
                ...stateMemoryAddress,
                rtcAddress,
              ]),
            ]
          : [
              bus(internalBusId, eepromBoard ? 2 : 4, eepromBoard ? 1 : 5, [
                0x20,
                eepromBoard ? 0x48 : 0x21,
                ...stateMemoryAddress,
                rtcAddress,
              ]),
              bus('isolated-sensors', eepromBoard ? 6 : 41, eepromBoard ? 7 : 42, [0x44]),
            ],
      leds:
        kinconyBoard || waveshareBoard
          ? []
          : eepromBoard
            ? [{ id: 'led-status', gpio: 39, value: true, valid: true }]
            : [
                { id: 'led-net', gpio: 7, value: true, valid: true },
                { id: 'led-status', gpio: 15, value: true, valid: true },
                { id: 'led-alarm', gpio: 16, value: false, valid: true },
              ],
      sensors: sensorPorts.map(({ id, gpio }) => ({
        id,
        gpio,
        ready: true,
        mode: 'open-drain-released',
        error: null,
      })),
      pinMap,
      ...(activeProfile?.peripherals ? { peripherals: activeProfile.peripherals } : {}),
      ...(activeProfile?.peripherals?.sdCard
        ? { sdCard: { ...(sdCards.get(activeProfile.boardId) || absentSdCard) } }
        : {}),
      ...(waveshareBoard
        ? {
            lcdReady: true,
            touchReady: true,
            ioHelper: {
              batteryVolts: 3.92,
              error: null,
              ready: true,
              refreshError: 0,
              recoveries: 0,
              lcdResetObserved: false,
            },
            imu: {
              ...activeProfile.peripherals.imu,
              present: true,
              valid: true,
              error: 0,
              accelerationG: { x: 0.02, y: -0.01, z: 1 },
              angularRateDps: { x: 0, y: 0, z: 0.02 },
              temperatureC: 25.5,
              updatedAtMs,
            },
            can: {
              running: true,
              bitrate: 500000,
              listenOnly: true,
              pendingFrames: 0,
              busOff: false,
              busErrors: 0,
            },
          }
        : {}),
      rtc: {
        model: rtcModel,
        busId: internalBusId,
        address: rtcAddress,
        present: true,
        valid: rtcValid,
        unixTime: rtcValid ? unixTime() : null,
        localTime: rtcValid ? localTime(unixTime()) : '',
        error: faults.rtc || null,
      },
      stateStorage: stateStorageSnapshot(),
    };
  }
  async function request(action) {
    activeRequests++;
    maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
    try {
      return await action();
    } finally {
      activeRequests--;
    }
  }
  return {
    snapshot,
    analogReading(id) {
      return analogSnapshot(profile(), Date.now() - startedAt).find((sample) => sample.id === id);
    },
    setAnalogInput(id, value) {
      const index = profile()?.peripherals?.adc?.inputs?.findIndex((channel) => channel.id === id);
      if (index === undefined || index < 0 || !Number.isFinite(value))
        throw new Error('Некорректное значение аналогового входа');
      (analogOverride ??= [])[index] = value;
    },
    stateStorageSnapshot,
    /** @brief Read saved controller settings lazily after all virtual services are initialized. */
    setStateStorageSource(read) {
      if (typeof read !== 'function') throw new TypeError('Expected a state storage source');
      stateStorageSource = read;
    },
    // Internal mock adapter for autonomous controllers, never an HTTP route.
    driveRelay(id, value) {
      const index = relayValues.findIndex((_, i) => id === `rly-0/${i + 1}`);
      if (index < 0 || index >= channelCount(true) || typeof value !== 'boolean')
        return 'Неизвестное реле';
      if (faults.relayWrite || faults.relays) return faults.relayWrite || faults.relays;
      relayValues[index] = value;
      return '';
    },
    lockInput(id) {
      const index = Array.from({ length: channelCount(false) }, (_, i) => `in-0/${i + 1}`).indexOf(
        id,
      );
      if (index < 0) throw new Error('Unknown simulated input');
      if (!inputLocks.has(index))
        inputLocks.set(index, inputOverride ? inputOverride[index] : true);
    },
    unlockInput(id) {
      inputLocks.delete(Number(id.split('/')[1]) - 1);
    },
    setInputLevel(id, value) {
      const index = Number(id.split('/')[1]) - 1;
      if (!inputLocks.has(index) || typeof value !== 'boolean')
        throw new Error('Input is not assigned to a simulated button');
      inputLocks.set(index, value);
    },
    setFaults(value) {
      Object.assign(faults, value);
    },
    setInputs(values) {
      if (
        !Array.isArray(values) ||
        values.length !== channelCount(false) ||
        !values.every((value) => typeof value === 'boolean')
      )
        throw new Error(`Expected ${channelCount(false)} raw boolean inputs`);
      inputOverride = [...values];
      for (const index of inputLocks.keys()) inputLocks.set(index, values[index]);
    },
    setAnalogInputs(values) {
      const count = profile()?.peripherals?.adc?.inputs?.length || 0;
      if (!Array.isArray(values) || values.length !== count || !values.every(Number.isFinite))
        throw new Error(`Expected ${count} finite analog inputs`);
      analogOverride = [...values];
    },
    setMicroSd({ present, totalBytes = 8 * 1024 ** 3, freeBytes = totalBytes, error = '', state }) {
      const activeProfile = profile();
      if (!activeProfile?.peripherals?.sdCard) throw new Error('В текущем профиле нет microSD');
      const nextState = state ?? (error ? 'error' : present ? 'mounted' : 'absent');
      const mounted = nextState === 'mounted';
      if (
        !Object.hasOwn(sdPresenceByState, nextState) ||
        !sdPresenceByState[nextState].includes(present) ||
        typeof error !== 'string' ||
        (error !== '' && nextState !== 'error') ||
        (mounted &&
          (!Number.isSafeInteger(totalBytes) ||
            totalBytes <= 0 ||
            !Number.isSafeInteger(freeBytes) ||
            freeBytes < 0 ||
            freeBytes > totalBytes))
      )
        throw new TypeError('Некорректное состояние microSD');
      sdCards.set(activeProfile.boardId, {
        state: nextState,
        present,
        totalBytes: mounted ? totalBytes : null,
        freeBytes: mounted ? freeBytes : null,
        error,
      });
    },
    async get() {
      return request(async () => {
        getRequests++;
        const captured = snapshot(); // Delayed GET makes stale-read races testable.
        await delay(faults.getDelayMs);
        return faults.poll
          ? { status: 503, data: { error: faults.poll } }
          : { status: 200, data: captured };
      });
    },
    async relay(data) {
      return request(async () => {
        relayRequests++;
        const index =
          typeof data.id === 'string'
            ? relayValues.findIndex((_, i) => data.id === `rly-0/${i + 1}`)
            : -1;
        if (typeof data.id !== 'string' || typeof data.value !== 'boolean')
          return { status: 400, data: { error: 'Некорректная команда реле' } };
        if (index < 0 || index >= channelCount(true))
          return { status: 404, data: { error: 'Неизвестное реле' } };
        const requestedBoardId = profile()?.boardId;
        await delay(faults.relayDelayMs);
        if (requestedBoardId !== profile()?.boardId)
          return { status: 409, data: { error: 'Аппаратный профиль изменился' } };
        if (faults.relayWrite) return { status: 503, data: { error: faults.relayWrite } };
        relayValues[index] = data.value;
        return { status: 200, data: { ok: true, hardware: snapshot() } };
      });
    },
    scan() {
      scanRequests++;
      if (!scanStartedAt || Date.now() - scanStartedAt >= 200) {
        scanStartedAt = Date.now();
        scanCompleted = false;
      }
      return { ok: true, queued: true };
    },
    reboot() {
      relayValues.fill(false);
      if (inputOverride?.length !== channelCount(false)) inputOverride = undefined;
      if (analogOverride?.length !== profile()?.peripherals?.adc?.inputs?.length)
        analogOverride = undefined;
      for (const index of inputLocks.keys())
        if (index >= channelCount(false)) inputLocks.delete(index);
      scanStartedAt = 0;
      scanCompleted = false;
    },
    get getRequests() {
      return getRequests;
    },
    get relayRequests() {
      return relayRequests;
    },
    get scanRequests() {
      return scanRequests;
    },
    get maxActiveRequests() {
      return maxActiveRequests;
    },
  };
}
module.exports = { createHardwareMock };
