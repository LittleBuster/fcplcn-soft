/**
 * @file meteo_mock.cts
 * @brief Provide deterministic virtual DHT22, DS18B20, Modbus RTU and NTC readings.
 */
'use strict';
import type { SimRecord, SimModule } from './model.ts';

const {
  validControllerBinding,
  encodeControllerReading,
} = require('../web/modules/rs485-controller-sources.ts');
const { validModbusMapping } = require('../web/modules/meteo.ts');

const defaultRs485 = Object.freeze({ baudRate: 9600, parity: 'even', stopBits: 1 });
const defaultRs485Server = Object.freeze({
  enabled: false,
  address: 1,
  channels: Object.freeze([]),
});
const defaultNtc = Object.freeze({ beta: 3950, referenceMv: 1240 });
const unavailableRegister = 0x8000;
// Two virtual meters expose temperature and humidity pairs at 0/1 and 2/3.
const modbusRegisters = new Map([
  [1, [215, 455, 228, 470]],
  [7, [217, 406, 229, 421, unavailableRegister]],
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

const hasFields = (value: SimRecord, fields: string[]) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === fields.length &&
  fields.every((field: string) => Object.hasOwn(value, field));
const integer = (value: number, minimum: number, maximum: number) =>
  Number.isInteger(value) && value >= minimum && value <= maximum;

/** @brief Resolve a simulated register or signal the absence of that measurement. */
function readModbusRegister(address: number, registerOffset: number) {
  return modbusRegisters.get(address)?.[registerOffset] ?? null;
}

/** @brief Match the firmware's shared UART settings and register layout. */
function validRs485(value: SimRecord) {
  return (
    hasFields(value, ['baudRate', 'parity', 'stopBits']) &&
    integer(value.baudRate, 1200, 115200) &&
    ['even', 'odd', 'none'].includes(value.parity) &&
    [1, 2].includes(value.stopBits)
  );
}

/** @brief Validate a Modbus sensor's address, registers and scaling. */
function validModbusSource(value: SimRecord) {
  return (
    (hasFields(value, modbusKeys) ||
      (hasFields(value, [...modbusKeys, 'sensorModel']) &&
        ['ntc10k', 'fcplcn'].includes(value.sensorModel))) &&
    validModbusMapping(value)
  );
}

/** @brief Check a server channel's source and measurement against the configured devices. */
function validServerBinding(binding: SimRecord, items: SimRecord[]) {
  if (!binding || !integer(binding.channel, 1, 32)) return false;
  const { source, meteoId, metric } = binding;
  if (source === 'cpu')
    return hasFields(binding, ['channel', 'source', 'metric']) && metric === 'temperature';
  if ('source' in binding)
    return (
      hasFields(binding, ['channel', 'source', 'itemId', 'metric']) &&
      validControllerBinding(binding)
    );

  const item = items.find((item: SimRecord) => item?.id === meteoId);
  return (
    hasFields(binding, ['channel', 'meteoId', 'metric']) &&
    typeof meteoId === 'string' &&
    ['dht22', 'onewire', 'ntc10k'].includes(item?.sensorType) &&
    (metric === 'temperature' || (metric === 'humidity' && item?.sensorType === 'dht22'))
  );
}

/** @brief Enforce the server address and channel limits for the simulated bus. */
function validRs485Server(value: SimRecord, items: SimRecord[]) {
  const controls = value?.controls;
  return (
    (hasFields(value, ['enabled', 'address', 'channels']) ||
      hasFields(value, ['enabled', 'address', 'channels', 'controls'])) &&
    typeof value.enabled === 'boolean' &&
    integer(value.address, 1, 247) &&
    Array.isArray(value.channels) &&
    value.channels.length <= 32 &&
    value.channels.every((binding: SimRecord) => validServerBinding(binding, items)) &&
    new Set(value.channels.map(({ channel }: SimRecord) => channel)).size ===
      value.channels.length &&
    (controls === undefined ||
      (Array.isArray(controls) &&
        controls.length <= 32 &&
        controls.every(
          (binding) =>
            hasFields(binding, ['channel', 'controller', 'itemId']) &&
            integer(binding.channel, 1, 32) &&
            ['lights', 'sockets', 'thermostats', 'tanks', 'irrigation'].includes(
              binding.controller,
            ) &&
            typeof binding.itemId === 'string' &&
            /^[a-zA-Z0-9_-]{1,32}$/.test(binding.itemId),
        ) &&
        new Set(controls.map(({ channel }) => channel)).size === controls.length))
  );
}

/** @brief Normalize the saved server channel map while retaining compatible legacy settings. */
function rs485ServerSettings(value: SimRecord, items: SimRecord[]) {
  return {
    enabled: value.enabled,
    address: value.address,
    channels: value.channels
      .filter((binding: SimRecord) => validServerBinding(binding, items))
      .map((binding: SimRecord) => ({ ...binding }))
      .sort((a: SimRecord, b: SimRecord) => a.channel - b.channel),
    ...(value.controls?.length && {
      controls: value.controls
        .map((binding: SimRecord) => ({ ...binding }))
        .sort((a: SimRecord, b: SimRecord) => a.channel - b.channel),
    }),
  };
}

/** @brief Determine whether a backup needs the server-mode extension. */
function usesRs485Server(value: SimRecord) {
  return (
    value.enabled ||
    value.address !== defaultRs485Server.address ||
    value.channels.length > 0 ||
    Boolean(value.controls?.length)
  );
}

/** @brief Match the firmware's signed tenths and unavailable value. */
function encodeServerReading(value: number | null) {
  if (value === null || !Number.isFinite(value)) return 0x8000;
  const raw = Math.sign(value) * Math.round(Math.abs(value) * 10);
  return raw > -32768 && raw <= 32767 ? raw & 0xffff : 0x8000;
}

/** @brief Determine whether a backup needs explicit Modbus sensor models. */
function usesModbusSensorModel(module: SimModule) {
  return (
    Array.isArray(module?.items) &&
    module.items.some(
      (item: SimRecord) =>
        item?.sensorType === 'modbus_rtu' && item.modbus?.sensorModel !== undefined,
    )
  );
}

/** @brief Identify virtual channels assigned to controller actions. */
function usesRs485Controls(meteo: SimModule, buttons: SimModule) {
  return Boolean(
    (meteo?.rs485Server && Object.hasOwn(meteo.rs485Server, 'controls')) ||
    (Array.isArray(buttons?.items) &&
      buttons.items.some((item: SimRecord) => item && Object.hasOwn(item, 'rs485'))),
  );
}

/** @brief Check thermistor-specific parameters before using a calibrated analogue input. */
function validNtcSource(value: SimRecord) {
  return (
    hasFields(value, ['beta', 'referenceMv']) &&
    integer(value.beta, 2000, 6000) &&
    integer(value.referenceMv, 500, 1650)
  );
}

/** @brief Detect configurations that require thermistor support on restore. */
function usesNtc(module: SimModule) {
  return (
    Array.isArray(module?.items) &&
    module.items.some((item: SimRecord) => item?.sensorType === 'ntc10k')
  );
}

/** @brief Model the 10 kΩ divider using the reference voltage measured on this same input. */
function ntcTemperature(
  volts: number,
  { beta, referenceMv }: { beta: number; referenceMv: number },
) {
  if (!Number.isFinite(volts) || volts <= 0 || volts >= 3.3) return null;
  const conductance = 1 + 3.3 * (1 / volts - 1000 / referenceMv);
  if (!(conductance > 0)) return null;
  const temperature = 1 / (1 / 298.15 - Math.log(conductance) / beta) - 273.15;
  return Number.isFinite(temperature) && temperature >= -55 && temperature <= 125
    ? temperature
    : null;
}

/** @brief Include serial settings in persistence/backup only when in use. */
function usesRs485(module: SimModule) {
  return (
    module.items.some((item: SimRecord) => item.sensorType === 'modbus_rtu') ||
    Boolean(
      module.rs485 &&
      Object.keys(defaultRs485).some(
        (key) => module.rs485[key] !== defaultRs485[key as keyof typeof defaultRs485],
      ),
    )
  );
}

/** @brief Compute the OneWire check byte over the supplied ROM bytes. */
function crc8(bytes: Uint8Array) {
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
/** @brief Check the size and integrity of a simulated OneWire ROM identifier. */
function validRom(value: string) {
  return (
    typeof value === 'string' &&
    /^28[0-9a-f]{14}$/i.test(value) &&
    crc8(Buffer.from(value, 'hex')) === 0
  );
}
/** @brief Generate stable, distinguishable OneWire identifiers for the selected port. */
function demoRoms(portId: string) {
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
  readChipTemperature,
}: {
  sensors: () => string[];
  analogReading: (id: string) => SimRecord;
  setAnalogInput: (id: string, value: number) => void;
  dhtClaimed: (port: string, data: SimRecord) => boolean;
  hasRs485: () => boolean;
  uptimeMs: () => number;
  readChipTemperature: () => number | null;
}) {
  const scans = new Map(),
    faults = new Map();
  const sources = new Map(),
    overrides = new Map();
  let generation = 0;
  let bus = defaultRs485;
  let server: SimRecord & { channels: readonly SimRecord[] } = defaultRs485Server;
  let enabled = false;
  /** @brief Identify a sensor binding so cached samples cannot survive a source change. */
  function signature(item: SimRecord) {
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
          server.enabled,
          item.modbus.sensorModel,
          ...modbusKeys.map((key) => item.modbus[key]),
        ])
      : physical;
  }
  /** @brief Enumerate the simulated sensor addresses on the selected port. */
  function devices(portId: string) {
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
  /** @brief Return the devices visible on the selected simulated bus. */
  function scan(data: SimRecord) {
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
  /** @brief Decode a simulated sensor sample and retain the reason for missing data. */
  function reading(item: SimRecord, enabled: boolean) {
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
      const fcplcn = mapping.sensorModel === 'fcplcn';
      const rawTemperature = readModbusRegister(mapping.address, mapping.temperatureRegister);
      const rawHumidity = readModbusRegister(mapping.address, mapping.humidityRegister);
      const signedTemperature =
        rawTemperature === null
          ? NaN
          : rawTemperature < 0x8000
            ? rawTemperature
            : rawTemperature - 0x10000;
      const temperature = signedTemperature * mapping.temperatureScale;
      const humidity = rawHumidity === null ? null : rawHumidity * mapping.humidityScale;
      const issue =
        error ||
        (!hasRs485()
          ? 'RS-485 недоступен на этой плате'
          : server.enabled
            ? 'Опрос Modbus приостановлен (RS485-SERVER)'
            : !modbusRegisters.has(mapping.address)
              ? 'Устройство Modbus не ответило'
              : sinceBinding < 250
                ? 'Ожидаем измерение'
                : rawTemperature === null || (fcplcn && rawTemperature === unavailableRegister)
                  ? 'Регистр температуры Modbus недоступен'
                  : temperature < -55 || temperature > 125
                    ? 'Некорректная температура Modbus'
                    : null);
      const humidityIssue =
        mapping.humidityRegister !== null &&
        (humidity === null || humidity > 100 || (fcplcn && rawHumidity === unavailableRegister)) &&
        'Влажность Modbus вне диапазона или недоступна';
      const ageMs = issue ? null : Math.min(uptimeMs(), (sinceBinding - 250) % 1000);
      return {
        available: !issue,
        error: issue || humidityIssue || null,
        temperatureC: issue ? null : temperature,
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
      temperatureC: issue ? null : selected!.temperatureC,
      humidityPct: null,
      ageMs: issue ? null : selected!.ageMs,
      devices: found,
    };
  }
  /** @brief Apply the controller's enabled state and injected faults to a sensor sample. */
  function controlledReading(item: SimRecord, enabled: boolean) {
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
    /** @brief Simulate loss or recovery of an individual sensor. */
    setReadFailure(id: string, failed: SimRecord) {
      if (failed) readFailures.add(id);
      else readFailures.delete(id);
    },
    /** @brief Bind the requested sensor or controller settings for this virtual device. */
    configure(module: SimModule) {
      bus = module.rs485 || defaultRs485;
      server = module.rs485Server || defaultRs485Server;
      enabled = module.enabled;
      for (const id of sources.keys())
        if (!module.items.some((item: SimRecord) => item.id === id)) sources.delete(id);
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
    /** @brief Read a range of registers with a consistent sample per source for this request. */
    serverRegisters(
      module: SimModule,
      { address, register, count }: SimRecord = {},
      controllerSnapshot: (source: string) => SimRecord,
    ) {
      if (
        !hasRs485() ||
        !server.enabled ||
        address !== server.address ||
        !integer(register, 0, 31) ||
        !integer(count, 1, 32 - register)
      )
        return null;
      const samples = new Map();
      const controllerSamples = new Map();
      let cpuWord;
      return Array.from({ length: count }, (_, index) => {
        const binding = server.channels.find(({ channel }) => channel === register + index + 1);
        if (binding?.source === 'cpu')
          return (cpuWord ??= encodeServerReading(readChipTemperature()));
        if (binding?.source) {
          if (!controllerSamples.has(binding.source))
            controllerSamples.set(binding.source, controllerSnapshot(binding.source));
          return encodeControllerReading(binding, controllerSamples.get(binding.source));
        }
        const item = binding && module.items.find(({ id }: SimRecord) => id === binding.meteoId);
        if (!item || readFailures.has(item.id)) return 0x8000;
        if (!samples.has(item.id)) samples.set(item.id, controlledReading(item, module.enabled));
        const sample = samples.get(item.id);
        const value = binding.metric === 'temperature' ? sample.temperatureC : sample.humidityPct;
        if (!sample.available || !Number.isFinite(sample.ageMs) || sample.ageMs > 15000)
          return 0x8000;
        return encodeServerReading(value);
      });
    },
    reading: controlledReading,
    /** @brief Return a measurement with its availability and freshness metadata. */
    observation(item: SimRecord, enabled: boolean) {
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
    /** @brief Supply a new simulated temperature and its age for the next observation. */
    setTemperature(item: SimRecord, temperatureC: number, { ageMs }: { ageMs?: number } = {}) {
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
    /** @brief Inject or clear the fault reported by a simulated port. */
    setFault(portId: string, error: string) {
      if (error) faults.set(portId, error);
      else faults.delete(portId);
    },
    /** @brief Clear transient weather state after a reboot or configuration change. */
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
  defaultRs485Server,
  usesRs485,
  usesRs485Server,
  rs485ServerSettings,
  readModbusRegister,
  usesModbusSensorModel,
  usesRs485Controls,
  validModbusSource,
  validRs485,
  validRs485Server,
  defaultNtc,
  usesNtc,
  validNtcSource,
};
