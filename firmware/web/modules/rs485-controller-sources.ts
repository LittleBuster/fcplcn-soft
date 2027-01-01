/**
 * @file rs485-controller-sources.ts
 * @brief Controller metrics offered by the RS-485 register editor and simulator.
 */
import type * as T from './types.ts';
type Metric = { label: string } & (
  | { type: 'level'; index: number }
  | {
      type:
        | 'flag'
        | 'number'
        | 'tenths'
        | 'phase'
        | 'mode'
        | 'holdReason'
        | 'readerAvailable'
        | 'readerPresent'
        | 'wetAvailable'
        | 'fault'
        | 'remainingMinutes'
        | 'startMinute'
        | 'daysMask';
      index?: never;
    }
);
type Metrics = Record<string, Metric>;
type MetricRow = Partial<Omit<T.Reading, 'rs485'> & Omit<T.Snapshot, 'rs485'>>;
interface Source {
  label: string;
  items: Metrics;
  summary?: Metrics;
  sensors?: Metrics;
}
const flag = (label: string): Metric => ({ label, type: 'flag' });
const number = (label: string): Metric => ({ label, type: 'number' });
const tenths = (label: string): Metric => ({ label, type: 'tenths' });
const enabled = flag('Включён');
const available = flag('Данные доступны');
const actual = flag('Реле включено');
const inputLevel = flag('Уровень входа HIGH');
const fault: Metric = { label: 'Есть ошибка', type: 'fault' };
const module = { enabled: flag('Модуль включён') };
const switches = {
  actual,
  state: flag('Сохранённое состояние'),
  available,
  inputLevel,
  fault,
};

export const controllerSources: Record<string, Source> = {
  sockets: { label: 'Розетки', items: switches },
  lights: { label: 'Свет', items: switches },
  thermostats: {
    label: 'Термостаты',
    items: {
      temperatureC: tenths('Температура, °C × 10'),
      setpointC: tenths('Заданная температура, °C × 10'),
      hysteresisC: tenths('Гистерезис, °C × 10'),
      actual,
      enabled,
      available,
      state: flag('Запрос на нагрев или охлаждение'),
      sensorAvailable: flag('Датчик доступен'),
      mode: { label: 'Режим (0 нагрев, 1 охлаждение)', type: 'mode' },
      inhibited: flag('Управление заблокировано'),
      usingCachedTemperature: flag('Используется последнее измерение'),
      inputAvailable: flag('Вход кнопки доступен'),
      inputLevel,
      holdRemainingSeconds: number('До конца паузы, с'),
      holdRemainingMinutes: { label: 'До конца паузы, мин', type: 'remainingMinutes' },
      holdReason: { label: 'Тип паузы', type: 'holdReason' },
      fault,
    },
  },
  security: {
    label: 'Охрана',
    summary: {
      ...module,
      armed: flag('Поставлено на охрану'),
      triggered: flag('Тревога'),
      pendingEntry: flag('Идёт задержка входа'),
      inhibited: flag('Снятие с охраны заблокировано'),
      phase: { label: 'Фаза охраны', type: 'phase' },
      remainingSeconds: number('До конца задержки, с'),
      readyToArm: flag('Готовность к постановке'),
      sirenActual: flag('Сирена включена'),
      sirenAvailable: flag('Сирена доступна'),
      entryDelaySeconds: number('Задержка входа, с'),
      exitDelaySeconds: number('Задержка выхода, с'),
      readerAvailable: { label: 'Считыватель доступен', type: 'readerAvailable' },
      readerPresent: { label: 'Ключ приложен', type: 'readerPresent' },
      fault,
    },
    items: {
      active: flag('Датчик сработал'),
      latched: flag('Срабатывание зафиксировано'),
      closed: flag('Контакт замкнут'),
      available,
      inputLevel,
      entryDelay: flag('Задержка входа для датчика'),
      fault,
    },
  },
  tanks: {
    label: 'Баки',
    items: {
      levelPct: number('Уровень воды, %'),
      enabled: flag('Мониторинг включён'),
      available,
      pumpActual: flag('Насос включён'),
      valveActual: flag('Кран открыт'),
      fillLevel: number('Уровень остановки набора'),
      level1Wet: { label: 'Вода на уровне 1', type: 'level', index: 0 },
      level2Wet: { label: 'Вода на уровне 2', type: 'level', index: 1 },
      level3Wet: { label: 'Вода на уровне 3', type: 'level', index: 2 },
      fault,
    },
  },
  irrigation: {
    label: 'Полив',
    items: {
      actual: flag('Полив идёт'),
      enabled: flag('Правило включено'),
      valveActual: flag('Кран открыт'),
      waterAvailable: flag('Вода доступна'),
      remainingSeconds: number('До конца полива, с'),
      remainingMinutes: { label: 'До конца полива, мин', type: 'remainingMinutes' },
      durationMinutes: number('Длительность, мин'),
      startMinute: { label: 'Время старта, минут с полуночи', type: 'startMinute' },
      daysMask: { label: 'Дни полива, битовая маска', type: 'daysMask' },
      fault,
    },
  },
  buttons: { label: 'Кнопки', items: { pressed: flag('Кнопка нажата'), available, fault } },
  leaks: {
    label: 'Протечки',
    items: {
      latched: flag('Протечка зафиксирована'),
      available,
      valveOpen: flag('Клапан открыт'),
      fault,
    },
    sensors: {
      wet: flag('Датчик мокрый'),
      latched: flag('Срабатывание зафиксировано'),
      available: { label: 'Данные доступны', type: 'wetAvailable' },
    },
  },
};

const validId = (id: string) => /^[a-zA-Z0-9_-]{1,32}$/.test(id);
const unavailable = 0x8000;

/** @brief Match the metric set to the selected controller and object. */
export function controllerMetrics(source: string, itemId: string): Metrics {
  if (!Object.hasOwn(controllerSources, source)) return {};
  const definition = controllerSources[source];
  if (itemId === '') return definition.summary || module;
  return source === 'leaks' && itemId.includes('/') ? definition.sensors || {} : definition.items;
}

/** @brief A saved mapping remains well formed if its object has been removed. */
export function validControllerBinding(
  binding: T.ChannelMapping,
): binding is Required<Pick<T.ChannelMapping, 'source' | 'itemId' | 'channel' | 'metric'>> {
  if (
    !binding ||
    Object.keys(binding).length !== 4 ||
    !Object.hasOwn(binding, 'channel') ||
    typeof binding.source !== 'string' ||
    !Object.hasOwn(controllerSources, binding.source) ||
    typeof binding.itemId !== 'string' ||
    typeof binding.metric !== 'string'
  )
    return false;
  const { source, itemId, metric } = binding;
  const id = itemId.split('/');
  if (
    itemId !== '' &&
    !(id.length === 1 && validId(id[0])) &&
    !(source === 'leaks' && id.length === 2 && id.every(validId))
  )
    return false;
  return Object.hasOwn(controllerMetrics(source, itemId), metric);
}

const phases = ['disarmed', 'exit_delay', 'armed', 'entry_delay', 'alarm'];
const thermostatModes = ['heating', 'cooling'];
const holdReasons = ['', 'minimum_on', 'minimum_off'];

/** @brief Convert a live controller metric to its numeric register value. */
function controllerValue(row: MetricRow, metric: string, { type, index }: Metric) {
  const value: unknown = row[metric as keyof MetricRow];
  switch (type) {
    case 'flag':
      return typeof value === 'boolean' ? Number(value) : null;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    case 'tenths':
      return typeof value === 'number' && Number.isFinite(value) ? value * 10 : null;
    case 'fault':
      return typeof row.error === 'string' || row.error === null
        ? Number(Boolean(row.error))
        : null;
    case 'phase':
    case 'mode':
    case 'holdReason': {
      const modes = type === 'phase' ? phases : type === 'mode' ? thermostatModes : holdReasons;
      const code = typeof value === 'string' ? modes.indexOf(value) : -1;
      return code >= 0 ? code : null;
    }
    case 'level': {
      const wet = row.levelsWet?.[index];
      return typeof wet === 'boolean' ? Number(wet) : null;
    }
    case 'readerAvailable':
      return typeof row.reader?.available === 'boolean' ? Number(row.reader.available) : null;
    case 'readerPresent':
      return row.reader?.available === true && typeof row.reader.present === 'boolean'
        ? Number(row.reader.present)
        : null;
    case 'wetAvailable':
      return Number(typeof row.wet === 'boolean');
    case 'remainingMinutes': {
      const seconds =
        metric === 'holdRemainingMinutes' ? row.holdRemainingSeconds : row.remainingSeconds;
      return seconds !== undefined && Number.isFinite(seconds) ? Math.ceil(seconds / 60) : null;
    }
    case 'startMinute': {
      const clock = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(row.startTime || '');
      return clock ? 60 * Number(clock[1]) + Number(clock[2]) : null;
    }
    case 'daysMask':
      return Array.isArray(row.days) &&
        row.days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)
        ? row.days.reduce((mask, day) => mask | (1 << (day - 1)), 0)
        : null;
    default:
      return null;
  }
}

/** @brief Encode the confirmed status snapshot as one Modbus input register. */
export function encodeControllerReading(binding: T.ChannelMapping, snapshot: T.Snapshot) {
  if (!snapshot || !validControllerBinding(binding)) return unavailable;
  const { source, itemId, metric } = binding;
  const [id, sensorId] = itemId.split('/');
  const item = itemId === '' ? undefined : snapshot.items?.find((row) => row.id === id);
  const row = sensorId
    ? item?.sensors?.find((sensor) => sensor.id === sensorId)
    : itemId === ''
      ? snapshot
      : item;
  if (!row) return unavailable;
  const value = controllerValue(row, metric, controllerMetrics(source, itemId)[metric]);
  if (value === null || !Number.isFinite(value)) return unavailable;
  const word = Math.sign(value) * Math.round(Math.abs(value));
  return word > -32768 && word <= 32767 ? word & 0xffff : unavailable;
}
