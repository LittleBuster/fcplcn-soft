/**
 * @file meteo_mock.cjs
 * @brief Provide deterministic virtual DHT22, DS18B20, Modbus RTU and NTC readings.
 */
'use strict';

const defaultRs485 = Object.freeze({ baudRate: 9600, parity: 'even', stopBits: 1 });
const defaultNtc = Object.freeze({ beta: 3950, referenceMv: 1240 });
// Two virtual meters expose temperature and humidity pairs at 0/1 and 2/3.
const modbusRegisters = new Map([
  [1, [215, 455, 228, 470]],
  [7, [217, 406, 229, 421]],
]);
const modbusKeys = [
  'address',
  'channel',
  'function',
  'temperatureRegister',
  'temperatureScale',
  'humidityRegister',
  'humidityScale',
];

const hasFields = (value, fields) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === fields.length &&
  fields.every((field) => Object.hasOwn(value, field));
const integer = (value, minimum, maximum) =>
  Number.isInteger(value) && value >= minimum && value <= maximum;
const validScale = (value) => Number.isFinite(value) && value > 0 && value <= 1000;
const validRegister = (value) => integer(value, 0, 65535);

/** @brief Match the firmware's shared UART settings and register layout. */
function validRs485(value) {
  return (
    hasFields(value, ['baudRate', 'parity', 'stopBits']) &&
    integer(value.baudRate, 1200, 115200) &&
    ['even', 'odd', 'none'].includes(value.parity) &&
    [1, 2].includes(value.stopBits)
  );
}

function validModbusSource(value) {
  return (
    hasFields(value, modbusKeys) &&
    integer(value.address, 1, 247) &&
    integer(value.channel, 1, 247) &&
    [3, 4].includes(value.function) &&
    validRegister(value.temperatureRegister) &&
    validScale(value.temperatureScale) &&
    (value.humidityRegister === null || validRegister(value.humidityRegister)) &&
    validScale(value.humidityScale)
  );
}

function validNtcSource(value) {
  return (
    hasFields(value, ['beta', 'referenceMv']) &&
    integer(value.beta, 2000, 6000) &&
    integer(value.referenceMv, 500, 1650)
  );
}

function usesNtc(module) {
  return Array.isArray(module?.items) && module.items.some((item) => item?.sensorType === 'ntc10k');
}

/** @brief Model the 10 kΩ divider using the reference voltage measured on this same input. */
function ntcTemperature(volts, { beta, referenceMv }) {
  if (!Number.isFinite(volts) || volts <= 0 || volts >= 3.3) return null;
  const conductance = 1 + 3.3 * (1 / volts - 1000 / referenceMv);
  if (!(conductance > 0)) return null;
  const temperature = 1 / (1 / 298.15 - Math.log(conductance) / beta) - 273.15;
  return Number.isFinite(temperature) && temperature >= -55 && temperature <= 125
    ? temperature
    : null;
}

/** @brief Include serial settings in persistence/backup only when in use. */
function usesRs485(module) {
  return (
    module.items.some((item) => item.sensorType === 'modbus_rtu') ||
    Boolean(
      module.rs485 &&
      Object.keys(defaultRs485).some((key) => module.rs485[key] !== defaultRs485[key]),
    )
  );
}

function crc8(bytes) {
  let crc = 0;
  for (let byte of bytes)
    for (let bit = 0; bit < 8; bit++) {
      const mix = (crc ^ byte) & 1;
      crc >>= 1;
      if (mix) crc ^= 0x8c;
      byte >>= 1;
    }
  return crc;
}
function validRom(value) {
  return (
    typeof value === 'string' &&
    /^28[0-9a-f]{14}$/i.test(value) &&
    crc8(Buffer.from(value, 'hex')) === 0
  );
}
function demoRoms(portId) {
  const index = Number(portId.split('/')[1]);
  const connectorGroup = portId.startsWith('sens-ext-0/') ? 0xfe : 0xff;
  return [1, 2].map((serial) => {
    const bytes = Buffer.from([0x28, connectorGroup, index, serial, 0x12, 0x34, 0x56]);
    return Buffer.concat([bytes, Buffer.from([crc8(bytes)])]).toString('hex');
  });
}
/** @brief Create queued virtual scans and timestamped samples, without emulating physical timing. */
function createMeteoMock({
  sensors,
  analogReading,
  setAnalogInput,
  dhtClaimed,
  hasRs485,
  uptimeMs,
}) {
  const scans = new Map(),
    faults = new Map();
  const sources = new Map(),
    overrides = new Map();
  let generation = 0;
  let bus = defaultRs485;
  let enabled = false;
  function signature(item) {
    const physical = `${item.portId}/${item.sensorType}/${item.address}`;
    if (item.sensorType === 'ntc10k') {
      const { beta, referenceMv } = item.ntc || defaultNtc;
      return JSON.stringify([physical, enabled, beta, referenceMv]);
    }
    return item.sensorType === 'modbus_rtu'
      ? JSON.stringify([
          physical,
          enabled,
          bus.baudRate,
          bus.parity,
          bus.stopBits,
          ...modbusKeys.map((key) => item.modbus[key]),
        ])
      : physical;
  }
  function devices(portId) {
    const scan = scans.get(portId);
    if (!scan?.complete || scan.error) return [];
    return demoRoms(portId).map((address, index) => ({
      address,
      temperatureC: faults.has(portId) ? null : 20.5 + Number(portId.split('/')[1]) + index / 2,
      available: !faults.has(portId),
      error: faults.get(portId) || null,
      ageMs: faults.has(portId) ? null : (Date.now() - scan.updatedAt) % 5000,
    }));
  }
  function scan(data) {
    if (
      !sensors().includes(data?.portId) ||
      (data.refresh !== undefined && typeof data.refresh !== 'boolean')
    )
      return { status: 400, data: { error: 'Некорректный сенсорный порт' } };
    if (dhtClaimed(data.portId, data))
      return { status: 409, data: { error: 'Порт занят DHT22 или контекст сканирования устарел' } };
    let job = scans.get(data.portId);
    if (!job || (data.refresh && !job.busy)) {
      job = { busy: true, complete: false, error: null, updatedAt: 0 };
      scans.set(data.portId, job);
      job.timer = setTimeout(() => {
        job.busy = false;
        job.complete = true;
        job.error = faults.get(data.portId) || null;
        job.updatedAt = Date.now();
      }, 250).unref();
    }
    return {
      status: 200,
      data: {
        ok: true,
        portId: data.portId,
        busy: job.busy,
        complete: job.complete,
        error: job.error,
        devices: devices(data.portId),
      },
    };
  }
  function reading(item, enabled) {
    const error = !enabled ? 'Модуль выключен' : faults.get(item.portId) || null;
    if (item.sensorType === 'ntc10k') {
      const sample = error ? null : analogReading(item.portId);
      const fresh = sample?.valid === true && sample.fresh === true;
      const temperature = fresh ? ntcTemperature(sample.value, item.ntc || defaultNtc) : null;
      const issue =
        error ||
        (!fresh
          ? 'Нет свежего аналогового измерения'
          : temperature === null
            ? 'Обрыв, короткое замыкание или температура вне диапазона NTC'
            : null);
      return {
        available: !issue,
        error: issue,
        temperatureC: issue ? null : temperature,
        humidityPct: null,
        ageMs: issue ? null : 0,
        sampledAtUptimeMs: issue ? null : uptimeMs(),
        devices: [],
      };
    }
    if (item.sensorType === 'modbus_rtu') {
      const source = sources.get(item.id);
      const mapping = item.modbus;
      const sinceBinding = source ? Date.now() - source.configuredAt : 0;
      const registers = modbusRegisters.get(mapping.address);
      const rawTemperature = registers?.[mapping.temperatureRegister];
      const rawHumidity = registers?.[mapping.humidityRegister];
      const humidity = rawHumidity === undefined ? null : rawHumidity * mapping.humidityScale;
      const issue =
        error ||
        (!hasRs485()
          ? 'RS-485 недоступен на этой плате'
          : !registers
            ? 'Устройство Modbus не ответило'
            : sinceBinding < 250
              ? 'Ожидаем измерение'
              : rawTemperature === undefined
                ? 'Регистр температуры Modbus недоступен'
                : null);
      const humidityIssue =
        mapping.humidityRegister !== null &&
        (humidity === null || humidity > 100) &&
        'Влажность Modbus вне диапазона или недоступна';
      const ageMs = issue ? null : Math.min(uptimeMs(), (sinceBinding - 250) % 1000);
      return {
        available: !issue,
        error: issue || humidityIssue || null,
        temperatureC: issue ? null : rawTemperature * mapping.temperatureScale,
        humidityPct: issue || humidityIssue ? null : humidity,
        ageMs,
        sampledAtUptimeMs: ageMs === null ? null : uptimeMs() - ageMs,
        devices: [],
      };
    }
    if (item.sensorType === 'dht22')
      return {
        available: !error,
        error,
        temperatureC: error ? null : 22 + Number(item.portId.split('/')[1]) / 10,
        humidityPct: error ? null : 45.5,
        ageMs: error ? null : Date.now() % 2000,
        devices: [],
      };
    const found = devices(item.portId),
      selected = found.find((device) => device.address === item.address);
    const issue =
      error ||
      (!selected
        ? scans.get(item.portId)?.busy
          ? 'Поиск датчиков'
          : 'Датчик не найден'
        : selected.error);
    return {
      available: !issue,
      error: issue,
      temperatureC: issue ? null : selected.temperatureC,
      humidityPct: null,
      ageMs: issue ? null : selected.ageMs,
      devices: found,
    };
  }
  function controlledReading(item, enabled) {
    const result = reading(item, enabled),
      override = overrides.get(signature(item));
    if (override && result.available) {
      if (item.sensorType !== 'ntc10k') result.temperatureC = override.temperatureC;
      if (override.ageMs !== undefined) result.ageMs = override.ageMs;
    }
    return result;
  }
  const readFailures = new Set();
  return {
    scan,
    setReadFailure(id, failed) {
      if (failed) readFailures.add(id);
      else readFailures.delete(id);
    },
    configure(module) {
      bus = module.rs485 || defaultRs485;
      enabled = module.enabled;
      for (const id of sources.keys())
        if (!module.items.some((item) => item.id === id)) sources.delete(id);
      for (const item of module.items) {
        if (sources.get(item.id)?.signature !== signature(item))
          sources.set(item.id, {
            signature: signature(item),
            generation: ++generation,
            sequence: 0,
            sampledAt: Date.now(),
            configuredAt: Date.now(),
          });
        if (module.enabled && item.sensorType === 'onewire') scan({ portId: item.portId });
      }
    },
    reading: controlledReading,
    observation(item, enabled) {
      const result = controlledReading(item, enabled),
        source = sources.get(item.id);
      if (source && result.available && Date.now() - source.sampledAt >= 1000) {
        source.sampledAt = Date.now();
        source.sequence++;
      }
      return {
        ...result,
        readFailed: readFailures.has(item.id),
        generation: source?.generation || 0,
        sequence: source?.sequence || 0,
        postChangeSample: Boolean(source?.sequence),
      };
    },
    setTemperature(item, temperatureC, { ageMs } = {}) {
      if (
        !Number.isFinite(temperatureC) ||
        temperatureC < -55 ||
        temperatureC > 125 ||
        (ageMs !== undefined && (!Number.isFinite(ageMs) || ageMs < 0))
      )
        throw new Error('Некорректная температура симулятора');
      if (item.sensorType === 'ntc10k') {
        const { beta, referenceMv } = item.ntc || defaultNtc;
        // Keep the inverse conversion inside the representable range at slider endpoints.
        const kelvin = Math.max(-55 + 1e-8, Math.min(125 - 1e-8, temperatureC)) + 273.15;
        const conductance = Math.exp(beta * (1 / 298.15 - 1 / kelvin));
        setAnalogInput(item.portId, 1 / (1000 / referenceMv + (conductance - 1) / 3.3));
      }
      overrides.set(signature(item), { temperatureC, ageMs });
      const source = sources.get(item.id);
      if (source) {
        source.sequence++;
        source.sampledAt = Date.now();
      }
    },
    setFault(portId, error) {
      if (error) faults.set(portId, error);
      else faults.delete(portId);
    },
    reset() {
      for (const scan of scans.values()) clearTimeout(scan.timer);
      scans.clear();
      sources.clear();
    },
  };
}
module.exports = {
  createMeteoMock,
  validRom,
  demoRoms,
  defaultRs485,
  usesRs485,
  validModbusSource,
  validRs485,
  defaultNtc,
  usesNtc,
  validNtcSource,
};
