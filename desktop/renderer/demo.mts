/**
 * @file demo.mts
 * @brief Local preview data and simulated control operations.
 */
import type { TileLayout, Channel, ChannelCommand, WireObject } from '../model.js';
// Демо не обращается к облаку. Рисунки общие для всех ролей, пока открыто приложение.
const people = (
  [
    ['Сергей Денисов', 'sergey', true, true, ['country', 'flat']],
    ['Анна Денисова', 'anna', false, true, ['country', 'flat']],
    ['Михаил Соколов', 'mikhail', false, false, ['country']],
    ['Мария Орлова', 'maria', false, true, ['flat']],
    ['Алексей Волков', 'alexey', false, true, ['country']],
  ] as [string, string, boolean, boolean, string[]][]
).map(([name, username, isAdmin, notificationsEnabled, homeIds]) => ({
  id: username,
  name,
  username,
  isAdmin,
  notificationsEnabled,
  homeIds,
}));
const houses = [
  { id: 'country', name: 'Загородный дом', illustration: 'house' },
  { id: 'flat', name: 'Квартира', illustration: 'apartment' },
];
const layouts = new Map();
const positions = new Map();
export const roles = { owner: 'Администратор', operator: 'Пользователь', viewer: 'Наблюдатель' };
/** @brief Build a simulated account with the selected permissions. */
export function demoSession(role: string) {
  const user = people[Object.keys(roles).indexOf(role)];
  const homes = houses
    .filter((h) => user.homeIds.includes(h.id))
    .map((h) => ({ ...h, role, canConfigure: user.isAdmin, securityControl: user.isAdmin }));
  const writable = role !== 'viewer';
  const key = (home: string) => user.id + '/' + home;
  const setpointWritable = writable && user.isAdmin;
  function build(flat: boolean) {
    const devices: Channel[] = [];
    function device(
      controller: string,
      name: string,
      room: string,
      value: boolean | null,
      fields = {},
    ) {
      const id = 'd' + devices.length;
      devices.push({
        deviceId: flat ? 'fcplcn-flat' : 'fcplcn-main',
        itemId: id,
        id,
        controller,
        room,
        name,
        online: true,
        value,
        writable: writable && ['lights', 'sockets', 'tanks', 'irrigation'].includes(controller),
        deviceName: flat ? 'Квартира' : 'Первый этаж',
        ...fields,
      });
      return devices.at(-1)!;
    }
    device('lights', 'Верхний свет', 'Гостиная', true);
    const floor = device('thermostats', 'Тёплый пол', 'Ванная', true, {
      temperatureC: 26.4,
      setpointC: 27,
      actual: true,
      writable,
      setpointWritable,
    });
    device('sockets', 'Кофемашина', 'Кухня', false);
    device('meteo', 'Датчик воздуха', 'Гостиная', null, {
      temperatureC: flat ? 23.6 : 22.4,
      humidityPct: 48,
    });
    device('lights', 'Торшер', 'Спальня', false);
    device('power', 'Электроснабжение', 'Электрощит', true, {
      phasePresent: flat ? [true] : [true, true, true],
    });
    if (!flat)
      device('tanks', 'Бак для полива', 'Участок', true, {
        levelPct: 67,
        levelsWet: [true, true, false],
        pumpActual: false,
        valveActual: true,
        pumpRelayId: 'rly-0/5',
        valveRelayId: 'rly-0/6',
        deviceName: 'Котельная',
      });
    device('leaks', 'Защита от протечек', 'Кухня', false, {
      valveOpen: true,
      latched: false,
      sensors: [
        { id: 'sink', name: 'Под мойкой', wet: false },
        { id: 'wash', name: 'Посудомойка', wet: false },
      ],
    });
    if (!flat) {
      device('heating', 'Отопление', 'Котельная', true, {
        deviceName: 'Котельная',
        writable: writable && user.isAdmin,
        actual: true,
        boilerAssigned: true,
        boilerActual: true,
        pumpAssigned: true,
        pumpActual: true,
        supplyTemperatureC: 62.1,
        returnTemperatureC: 48.6,
        pumpSupplyTemperatureC: 34.8,
        pumpReturnTemperatureC: 29.2,
        floorTemperatures: [
          { id: 'bath', name: 'Ванная', temperatureC: 26.4 },
          { id: 'hall', name: 'Прихожая', temperatureC: 24.8 },
          { id: 'kitchen', name: 'Кухня', temperatureC: 25.5 },
        ],
      });
      device('irrigation', 'Полив газона', 'Участок', true, {
        tankId: 'd6',
        days: [1, 3, 5],
        startTime: '07:00',
        durationMinutes: 20,
        waterAvailable: true,
        actual: false,
        valveActual: false,
        deviceName: 'Котельная',
      });
      device('meteo', 'Датчик пола', 'Кухня', null, { temperatureC: 25.5, sensorType: 'ntc10k' });
    }
    device('thermostats', 'Радиатор', 'Гостиная', true, {
      temperatureC: 22.4,
      setpointC: 22,
      actual: false,
      writable,
      setpointWritable,
    });
    device('thermostats', 'Радиатор', 'Спальня', true, {
      temperatureC: 20.8,
      setpointC: 21,
      actual: true,
      writable,
      setpointWritable,
    });
    device('meteo', 'На улице', flat ? 'Балкон' : 'Участок', null, {
      temperatureC: flat ? -2.6 : -4.8,
      humidityPct: 79,
    });
    device('security', 'Охрана дома', 'Прихожая', false, { triggered: false });
    const scenes = [
      ['home', 'Я дома', 'Снять охрану и включить свет в гостиной'],
      ['away', 'Ушёл', 'Выключить свет и розетки, включить охрану'],
      ['prepare', 'Готовлюсь', 'Включить свет и прогреть пол до 28 °C'],
      ['morning', 'Доброе утро', 'Включить кофемашину и свет в гостиной', 'sunrise', 'amber'],
      ['night', 'Спокойной ночи', 'Погасить свет и установить в спальне 20 °C', 'moon', 'violet'],
      ['evening', 'Вечер', 'Оставить включённым только торшер', 'light', 'cyan'],
    ].map(([id, name, description, icon, color]) => ({
      id,
      name,
      appearance: { icon, color },
      description,
      writable: writable && (!['home', 'away'].includes(id) || user.isAdmin),
    }));
    const events: WireObject[] = [];
    function log(operation: string, target: string, actorName: string, minutes = 0) {
      events.unshift({
        id: events.length,
        at: new Date(Date.now() - minutes * 60000).toISOString(),
        actorName,
        operation,
        target,
        status: 'applied',
      });
    }
    log('Все фазы в норме', 'Электрощит', 'Система', 182);
    log('Полив завершён', 'Участок', 'Система', 122);
    log('Освещение выключено', 'Торшер · Спальня', 'Анна Денисова', 64);
    log('Достигнута заданная температура', 'Радиатор · Гостиная', 'Система', 45);
    log('Обогрев включён', 'Тёплый пол · Ванная', 'Система', 31);
    log('Питание выключено', 'Кофемашина · Кухня', 'Анна Денисова', 18);
    log('Охрана снята', 'Прихожая', 'Сергей Денисов', 9);
    log('Сценарий запущен', 'Я дома', 'Сергей Денисов', 9);
    function command(action: ChannelCommand) {
      if (!writable) throw Error('Доступен только просмотр.');
      const item = devices.find((d) => d.id === action.id);
      if (action.sceneId !== undefined) {
        const scene = scenes.find((s) => s.id === action.sceneId);
        if (!scene?.writable) throw Error('Недостаточно прав.');
        const security = devices.find((d) => d.controller === 'security');
        const bedroom = devices.find((d) => d.controller === 'thermostats' && d.room === 'Спальня');
        switch (scene.id) {
          case 'home':
            security!.value = false;
            devices[0].value = true;
            break;
          case 'away':
            security!.value = true;
            devices[0].value = devices[2].value = devices[4].value = false;
            break;
          case 'night':
            devices[0].value = devices[4].value = false;
            bedroom!.setpointC = 20;
            break;
          case 'morning':
            devices[0].value = devices[2].value = true;
            break;
          case 'prepare':
            devices[0].value = true;
            floor.setpointC = 28;
            break;
          case 'evening':
            devices[0].value = false;
            devices[4].value = true;
            break;
        }
        log('Сценарий запущен', scene.name, user.name);
      } else if (item?.setpointWritable && Number.isFinite(action.setpointC)) {
        item.setpointC = action.setpointC;
        log('Задано ' + item.setpointC + ' °C', item.name + ' · ' + item.room, user.name);
      } else if (item?.writable && typeof action.value === 'boolean') {
        item.value = action.value;
        log(item.value ? 'Включено' : 'Выключено', item.name + ' · ' + item.room, user.name);
      } else throw Error('Действие недоступно.');
      for (const device of devices)
        if (device.controller === 'thermostats')
          device.actual = device.value && device.temperatureC! < device.setpointC!;
      const heat = devices.find((d) => d.controller === 'heating');
      if (heat) {
        heat.boilerActual =
          heat.value && devices.some((d) => d.controller === 'thermostats' && d.actual);
        heat.pumpActual = heat.value && floor.actual;
        heat.actual = heat.boilerActual || heat.pumpActual;
      }
      return { status: 'applied' };
    }
    return {
      snapshot: {
        online: true,
        devices,
        scenes,
        plcs: [{ id: 'plc', name: 'Первый этаж', online: true }],
      },
      command,
      events,
    };
  }
  const store = new Map(homes.map((h) => [h.id, build(h.id === 'flat')]));
  return {
    user,
    homes,
    api: {
      camera: async (_id: string, _home: string, route: string) => {
        if (route === '/cameras') return { cameras: [] };
        throw new Error('Войдите в облако, чтобы подключить камеры хаба.');
      },
      cancelCamera: async () => {},
      tileLayout: (home: string) => layouts.get(key(home)) || { order: [], revision: 0 },
      saveTileLayout(home: string, { order, revision }: TileLayout) {
        const layout = { order: [...order], revision: revision + 1 };
        layouts.set(key(home), layout);
        return layout;
      },
      tilePosition: (home: string) => positions.get(key(home)) || 0,
      setTilePosition: (home: string, position: number) => positions.set(key(home), position),
      setIllustration: (id: string, illustration: string) => {
        const home = homes.find((h) => h.id === id);
        if (!home?.canConfigure || !Object.hasOwn(window.homeCloud.illustrations, illustration))
          throw new Error('Не удалось изменить рисунок.');
        houses.find((h) => h.id === id)!.illustration = illustration;
        return { ...home, illustration };
      },
      snapshot: (id: string) => {
        const snapshot = store.get(id)!.snapshot;
        return { ...snapshot, devices: snapshot.devices.map((d) => ({ ...d, tile: demoTile(d) })) };
      },
      command: (id: string, action: ChannelCommand) => store.get(id)!.command(action),
      events: (id: string) => store.get(id)!.events,
      users: () => ({ users: people, homes: houses }),
      history: (home: string, id: string, period: number | string) => {
        const d = store.get(home)!.snapshot.devices.find((d) => d.id === id)!;
        const hours = typeof period === 'number' ? period : period === 'week' ? 168 : 24;
        const now = Date.now();
        const count = d.controller === 'meteo' ? hours - 1 : Math.max(120, hours * 3);
        const points = Array.from({ length: count + 1 }, (_, i) => {
          const x = i / count,
            a = (x * hours) / 24;
          const wave = Math.sin(a * 7 - 1.6) * (1 - x);
          const at = new Date(now - (1 - x) * hours * 3600000).toISOString();
          if (d.controller === 'heating') {
            return {
              at,
              boilerSupplyC: d.supplyTemperatureC! + wave * 8,
              boilerReturnC: d.returnTemperatureC! + wave * 4,
              pumpSupplyC: d.pumpSupplyTemperatureC! + wave * 3,
              pumpReturnC: d.pumpReturnTemperatureC! + wave * 2,
              floor: d.floorTemperatures!.map(({ id, temperatureC }) => ({
                id,
                temperatureC: temperatureC! + wave * 1.2,
              })),
            };
          }
          const temperatureC =
            d.temperatureC! +
            (1 - x) * (-0.55 + 1.6 * Math.sin(a * 7 - 1.6)) +
            0.61 * Math.sin((x - 1) * Math.PI * 6) +
            0.25 * Math.sin((x - 1) * Math.PI * 12);
          if (d.controller === 'meteo')
            return {
              hour: new Date(now - (count - i) * 3600000).toISOString(),
              temperatureC,
              humidityPct: Number.isFinite(d.humidityPct) ? d.humidityPct! - wave * 6 : null,
            };
          return {
            at,
            temperatureC,
            setpointC: d.setpointC! - (x < 0.29 || (x > 0.58 && x < 0.79) ? 1.5 : 0),
          };
        });
        if (typeof period === 'number') return points;
        const common = { deviceName: d.deviceName, period, points };
        if (d.controller === 'meteo') return { ...common, sensorName: d.name };
        const intervals = points.slice(1).map((next, i) => {
          const p = points[i];
          const span = { from: p.at, to: next.at };
          if (d.controller === 'heating')
            return { ...span, boilerOn: i % 15 > 5, pumpOn: i % 15 > 3, alarmOn: false };
          return { ...span, setpointC: p.setpointC, relayOn: p.temperatureC! < p.setpointC! };
        });
        const range = { ...common, from: points[0].at, to: points[count].at, intervals };
        if (d.controller === 'heating')
          return {
            ...range,
            circuits: d.floorTemperatures!.map(({ id, name }) => ({ id, name })),
            sampleIntervalMs: (hours * 3600000) / count,
          };
        return { ...range, thermostatName: d.name };
      },
    },
  };
}

// The hub uses a single PLC reference per channel, including its monitoring cards.
/** @brief Project a synthetic channel into a shared tile. */
function demoTile(d: Channel) {
  const device = {
    id: d.deviceName === 'Котельная' ? 'fcplcn-boiler' : 'fcplcn-main',
    name: d.deviceName,
    room: d.room,
    online: d.online,
    status: 'online',
    controllers: {},
  };
  const shared = { key: d.id, device, kind: d.controller, room: d.room };
  const module = { fresh: d.online, enabled: true };
  if (d.controller === 'power') return { ...shared, module, line: d };
  if (d.controller === 'heating')
    return { ...shared, module: { ...module, ...d, enabled: d.value } };
  const item = {
    available: d.online,
    enabled: d.value,
    actual: d.value,
    sensorType: d.controller === 'meteo' ? 'dht22' : undefined,
    ...d,
  };
  return { ...shared, item, module: { fresh: d.online, data: { enabled: true } } };
}
