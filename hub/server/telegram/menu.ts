/**
 * @file menu.ts
 * @brief Private reply-keyboard navigation over verified PLC states and explicit SET operations.
 */
import { irrigationDays } from '../../shared/irrigation.js';
import { leakStatus, validLeakRevision, valveCommand } from '../../shared/leaks.js';
import { createHash } from 'node:crypto';
import type { MeteoHistoryPeriod } from '../../shared/meteo-history.js';
import type { HistoryPeriod } from '../../shared/history-routes.js';
import {
  boilerProtectionLines,
  controllerItemDetails,
  controllerItemStatusLines,
  controllerModuleDetails,
  controllerModuleSummaryLines,
  itemName,
  monitoringSections,
  monitoringUnavailable,
  rows,
  telegramMonitoringKinds,
  telegramMonitoringTitles,
  text,
  type TelegramMonitoringKind,
} from '../../shared/telegram-controller-status.js';
import {
  formatTelegramMessage,
  matchesTelegramScene,
  telegramSceneShortcuts,
  telegramSceneTarget,
  type TelegramSceneTarget,
} from '../../shared/telegram-format.js';
import type { TelegramControllerSettingsActions } from './controller-settings.js';
import {
  handleTelegramSettings,
  parseTelegramSetting,
  settingPrompts,
  renderTelegramSettings,
  type SettingEditor,
  type SettingsAction,
} from './settings-menu.js';
import type { EngineSnapshot } from '../../src/engine-types.js';
import type {
  CommandView,
  ControllerKind,
  DeviceView,
  HouseSecurityView,
  SceneRun,
  ScenesSnapshot,
  SwitchCommandTarget,
  WritableControllerKind,
} from '../../shared/types.js';
import type { TelegramPhoto, TelegramReply } from './client.js';
import type { TelegramHistoryRoute } from './history.js';

export interface TelegramActions {
  snapshot(): EngineSnapshot;
  scenes(): ScenesSnapshot;
  command(
    deviceId: string,
    kind: WritableControllerKind,
    itemId: string,
    value: boolean,
    target?: SwitchCommandTarget,
  ): Promise<CommandView>;
  runScene(id: string, signal?: AbortSignal, revision?: number): SceneRun | Promise<SceneRun>;
  houseStatus?(): HouseSecurityView | undefined;
  setSceneSchedule?(id: string, revision: number, enabled: boolean): Promise<void>;
  meteoChart?(
    deviceId: string,
    itemId: string,
    period: MeteoHistoryPeriod,
  ): Promise<TelegramPhoto | null>;
  historyChart?(route: TelegramHistoryRoute, period: HistoryPeriod): Promise<TelegramPhoto | null>;
  cameras?(): Promise<CameraEntry[]>;
  cameraSnapshot?(id: string): Promise<Buffer>;
  service?: TelegramControllerSettingsActions['service'];
}

type CameraEntry = { id: string; name: string };
type Row = Record<string, unknown>;
type Page = {
  view:
    | 'home'
    | 'cameras'
    | 'scenes'
    | 'scheduled'
    | 'scene'
    | 'device'
    | 'monitoring'
    | 'boiler-protection'
    | 'module'
    | 'module-settings'
    | 'item';
  sceneId?: string;
  details?: boolean;
  deviceId?: string;
  kind?: ControllerKind;
  monitoringKind?: TelegramMonitoringKind;
  itemId?: string;
  page: number;
};
type CommandAction = {
  deviceId: string;
  bootId: string | null;
  connectionGeneration?: number;
  revision: number;
  value: boolean;
} & (
  | { type: 'set'; kind: WritableControllerKind; itemId: string }
  | { type: 'batch'; kind: 'sockets' | 'lights' }
);
type Action =
  | CommandAction
  | SettingsAction
  | ({ type: 'schedule'; enabled: boolean } & TelegramSceneTarget)
  | { type: 'meteo-chart'; deviceId: string; itemId: string; period: MeteoHistoryPeriod }
  | { type: 'history-chart'; route: TelegramHistoryRoute; period: HistoryPeriod }
  | { type: 'camera-photo'; camera: CameraEntry }
  | { type: 'page'; page: Page }
  | ({ type: 'scene' } & TelegramSceneTarget)
  | {
      type: 'leak-valve';
      deviceId: string;
      itemId: string;
      open: boolean;
      confirmed?: boolean;
      closeSequence?: unknown;
      latched?: boolean;
      revision: number;
      bootId: string | null;
      connectionGeneration?: number;
    };
interface Session {
  page: Page;
  actions: Map<string, Action>;
  updated: number;
  lastRun?: string;
  cameras?: CameraEntry[];
  editor?: SettingEditor;
  confirmLeak?: boolean;
}
const kinds: ControllerKind[] = [
  'sockets',
  'lights',
  'meteo',
  'thermostats',
  'security',
  'tanks',
  'irrigation',
  'leaks',
];
const titles: Record<ControllerKind, string> = {
  sockets: 'Розетки',
  lights: 'Свет',
  meteo: 'Метео',
  thermostats: 'Термостаты',
  security: 'Охрана',
  tanks: 'Баки',
  irrigation: 'Полив',
  leaks: 'Защита от протечек',
};
const icons: Record<ControllerKind, string> = {
  sockets: '🔌',
  lights: '💡',
  meteo: '🌤',
  thermostats: '🌡',
  security: '🛡',
  tanks: '🛢',
  irrigation: '💧',
  leaks: '💧',
};
const pageSize = 12;
const cameraMenu = '📷 Камеры';
/** @brief Construct the top-level home menu. */
const home = (): Page => ({ view: 'home', page: 0 });
// Include the complete target identity: names, ordinals and item IDs alone can repeat across PLCs.
/** @brief Derive a stable selection tag from the complete target identity. */
const tag = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 8);
const sceneTag = ({ id, revision, content }: TelegramSceneTarget) =>
  tag(id, String(revision), content);
/** @brief Resolve an operator-facing device name. */
const deviceName = (device: DeviceView) => text(device.name, device.id);
/** @brief Describe the confirmed outcome of a controller command. */
const commandResult = (command: CommandView) =>
  command.status === 'applied'
    ? '✅ PLC подтвердил изменение.'
    : command.status === 'unknown'
      ? '❔ Результат неизвестен. Команда не повторяется; обновите состояние.'
      : '⚠️ ' + text(command.error, 'PLC не подтвердил изменение.');

/** @brief Bound per-chat menus and map exact displayed labels to IDs and captured explicit values. */
export class TelegramMenu {
  private readonly sessions = new Map<string, Session>();
  /** @brief Configure bot actions and the wait for device state to settle after a command. */
  constructor(
    private readonly actions: TelegramActions,
    private readonly settleMs = 2000,
    private readonly productName = 'FCPLCn',
  ) {}

  /** @brief Discard the conversation’s navigation state. */
  clear(): void {
    this.sessions.clear();
  }

  /** @brief Resolve the active menu state for a chat. */
  private session(chatId: string): Session {
    const now = Date.now();
    for (const [id, session] of this.sessions)
      if (now - session.updated > 30 * 60_000) this.sessions.delete(id);
    let current = this.sessions.get(chatId);
    if (!current) {
      if (this.sessions.size >= 128) this.sessions.delete(this.sessions.keys().next().value!);
      current = { page: home(), actions: new Map(), updated: now };
      this.sessions.set(chatId, current);
    }
    current.updated = now;
    return current;
  }

  /** @brief Reject stale boot evidence and unavailable modules before any shared control callback. */
  private commandable({ deviceId, kind, bootId, connectionGeneration, revision }: CommandAction) {
    const snapshot = this.actions.snapshot();
    const device = snapshot.devices.find((entry) => entry.id === deviceId);
    if (
      !snapshot.broker.connected ||
      !device?.online ||
      device.status !== 'online' ||
      !bootId ||
      device.bootId !== bootId ||
      device.connectionGeneration !== connectionGeneration ||
      !device.controllers[kind]?.fresh
    )
      throw new Error('Нет свежей связи с PLC. Обновите меню; команда не отправлена.');
    if (
      !Number.isInteger(revision) ||
      revision < 1 ||
      revision > 0xffff_ffff ||
      device.controllers[kind]?.data.revision !== revision
    )
      throw new Error('Настройки модуля изменились или ревизия недоступна. Обновите меню.');
    if (device.controllers[kind]?.data.enabled !== true)
      throw new Error('Контроллер выключен. Включите его в настройках PLC.');
    return {
      device,
      target: {
        bootId,
        baseRevision: revision,
        ...(kind === 'security' && { connectionGeneration }),
      },
    };
  }

  /** @brief Handle only current keyboard actions; free-form or old buttons never become commands. */
  async handle(
    chatId: string,
    input: string,
    permitted: () => boolean,
    signal?: AbortSignal,
  ): Promise<TelegramReply> {
    const session = this.session(chatId);
    // The confirmation belongs only to the exact button on the preceding keyboard.
    session.confirmLeak = false;
    let notice = '';
    if (/^\/(?:start|menu)(?:@[A-Za-z0-9_]+)?(?:\s.*)?$/.test(input) || input === '🏠 Главное') {
      session.page = home();
      session.editor = undefined;
      return this.render(session);
    }
    if (input === '/id') return this.render(session, `Ваш Chat ID: ${chatId}`);
    if (input === '🔄 Обновить') {
      if (session.page.view === 'boiler-protection')
        return this.renderBoilerProtection(session, permitted);
      if (session.page.view === 'cameras') return this.renderCameras(session, permitted);
      return this.render(session);
    }
    const action = session.actions.get(input);
    if (!action) {
      const editor = session.editor;
      if (editor?.field && settingPrompts[editor.field] && permitted()) {
        const value = parseTelegramSetting(editor.field, input);
        if (!value) return this.render(session, '⚠️ Проверьте формат значения.');
        editor.candidate = value;
        return this.render(session);
      }
      return this.render(
        session,
        'Используйте актуальные кнопки меню. Старые команды не повторяются.',
      );
    }
    if (action.type === 'page') {
      session.page = action.page;
      session.editor = undefined;
      if (session.page.view === 'boiler-protection')
        return this.renderBoilerProtection(session, permitted);
      if (session.page.view === 'cameras') return this.renderCameras(session, permitted);
    } else if (action.type === 'camera-photo') {
      const { camera } = action;
      const page = session.page;
      if (!permitted()) return this.render(session, 'Запрос устарел или доступ отозван.');
      try {
        const photo = await this.actions.cameraSnapshot?.(camera.id);
        if (page !== session.page || !permitted())
          return this.render(session, 'Запрос устарел или доступ отозван.');
        if (photo)
          return {
            ...this.render(session),
            cameraPhoto: { photo, caption: `📷 ${camera.name}` },
          };
      } catch {
        // Do not expose private camera or connection details in the chat.
      }
      notice = '⚠️ Не удалось получить снимок с камеры.';
    } else if (action.type === 'leak-valve') {
      try {
        const snapshot = this.actions.snapshot();
        const device = snapshot.devices.find(({ id }) => id === action.deviceId);
        const module = device?.controllers.leaks;
        const item = rows(module?.data.items).find(({ id }) => id === action.itemId);
        if (
          !this.actions.service ||
          !permitted() ||
          !snapshot.broker.connected ||
          !device?.online ||
          !device.management?.supported ||
          !action.bootId ||
          device.bootId !== action.bootId ||
          device.connectionGeneration !== action.connectionGeneration ||
          !module?.fresh ||
          !item
        )
          throw new Error('Нет свежей связи с PLC. Обновите меню.');
        if (
          action.open &&
          (!validLeakRevision(action.revision) || module.data.revision !== action.revision)
        )
          throw new Error('Настройки зоны изменились. Подтвердите открытие заново.');
        if (action.open && !leakStatus(item, true, module.data.enabled === true).canOpen)
          throw new Error('Открытие заблокировано. Проверьте датчики и кран.');
        if (
          action.open &&
          (action.closeSequence !== item.closeSequence ||
            action.latched !== (item.latched === true))
        )
          throw new Error('Состояние защиты изменилось. Подтвердите открытие заново.');
        if (action.open && !action.confirmed) {
          session.confirmLeak = true;
          return this.render(
            session,
            'Подтвердите открытие воды после устранения причины протечки.',
          );
        }
        session.actions.delete(input);
        const result = await this.actions.service(
          device.id,
          'POST',
          '/controllers/leaks/valve',
          valveCommand(
            action.itemId,
            action.open,
            action.revision,
            action.bootId,
            action.closeSequence,
          ),
        );
        const data = result.data as Row | undefined;
        if (result.status !== 200 || data?.ok !== true)
          throw new Error(text(data?.error, 'PLC не подтвердил операцию.'));
        const valveOpen = rows(data.items).find(({ id }) => id === action.itemId)?.valveOpen;
        if (valveOpen !== action.open || (action.open && data.revision !== action.revision))
          throw new Error('PLC не подтвердил состояние реле крана.');
        notice = action.open
          ? '✅ PLC подтвердил включение реле крана.'
          : '✅ PLC подтвердил отключение реле крана.';
      } catch (error) {
        notice =
          '⚠️ ' + text(error instanceof Error ? error.message : '', 'Команда не отправлена.');
      }
    } else if (action.type === 'meteo-chart' || action.type === 'history-chart') {
      if (!permitted()) return this.render(session, 'Запрос устарел или доступ отозван.');
      try {
        const chart =
          action.type === 'meteo-chart'
            ? await this.actions.meteoChart?.(action.deviceId, action.itemId, action.period)
            : await this.actions.historyChart?.(action.route, action.period);
        if (!permitted()) return this.render(session, 'Запрос устарел или доступ отозван.');
        if (chart) return { ...this.render(session), chart };
        notice = 'За этот период ещё нет показаний.';
      } catch {
        notice = '⚠️ Не удалось построить график. Попробуйте ещё раз.';
      }
    } else if (action.type === 'schedule') {
      if (!permitted()) return this.render(session, 'Запрос устарел или доступ отозван.');
      try {
        if (!this.actions.setSceneSchedule) throw new Error('Изменение расписания недоступно.');
        if (!matchesTelegramScene(this.actions.scenes().definitions, action))
          throw new Error('Сценарий изменён или удалён. Обновите меню.');
        await this.actions.setSceneSchedule(action.id, action.revision, action.enabled);
        notice = action.enabled ? '✅ Расписание включено.' : '✅ Расписание приостановлено.';
      } catch (error) {
        notice =
          '⚠️ ' + text(error instanceof Error ? error.message : '', 'Расписание не изменено.');
      }
    } else if (
      action.type === 'module-enabled' ||
      action.type === 'settings' ||
      action.type === 'setting-field' ||
      action.type === 'setting-value' ||
      action.type === 'setting-page' ||
      action.type === 'setting-back' ||
      action.type === 'setting-save'
    ) {
      return this.handleSettings(session, action, permitted);
    } else if (action.type === 'scene') {
      if (!permitted()) return this.render(session, 'Запрос устарел или доступ отозван.');
      try {
        if (!matchesTelegramScene(this.actions.scenes().definitions, action))
          throw new Error('Сценарий изменён или удалён. Обновите меню.');
        const run = await this.actions.runScene(action.id, signal, action.revision);
        session.lastRun = run.id;
        const deadline = Date.now() + this.settleMs;
        while (
          Date.now() < deadline &&
          permitted() &&
          this.actions.scenes().activeRun?.id === run.id
        )
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        notice = this.sceneResult(
          this.actions.scenes().runs.find((entry) => entry.id === run.id) || run,
        );
      } catch (error) {
        notice = '⚠️ ' + text(error instanceof Error ? error.message : '', 'Сценарий не запущен.');
      }
    } else {
      try {
        const { device, target } = this.commandable(action);
        const module = device.controllers[action.kind]!;
        if (action.type === 'batch') {
          const candidates = rows(module.data.items);
          let applied = 0,
            refused = 0,
            unknown = 0,
            processed = 0;
          for (const item of candidates) {
            if (!permitted()) break;
            processed++;
            const { device: current } = this.commandable(action);
            const fresh: Row | undefined = rows(current.controllers[action.kind]?.data.items).find(
              (row) => row.id === item.id,
            );
            if (!fresh || fresh.available !== true || typeof fresh.actual !== 'boolean') {
              refused++;
              continue;
            }
            // A fresh report can predate a local switch. Count only the PLC's ACK for this batch.
            const result = await this.actions.command(
              action.deviceId,
              action.kind,
              String(item.id),
              action.value,
              target,
            );
            if (result.status === 'applied') applied++;
            else if (result.status === 'unknown') {
              unknown++;
              break;
            } else refused++;
          }
          notice =
            `Подтверждено: ${applied}/${candidates.length}.` +
            (refused ? ` Недоступно или отклонено: ${refused}.` : '') +
            (unknown ? ' ❔ Есть неподтверждённая команда; дальнейшая отправка остановлена.' : '') +
            (processed < candidates.length
              ? ` Не отправлено: ${candidates.length - processed}.`
              : '');
        } else {
          if (!permitted()) return this.render(session, 'Запрос устарел или доступ отозван.');
          if (action.kind === 'security') {
            if (
              typeof module.data.armed !== 'boolean' ||
              (action.value && module.data.readyToArm !== true && module.data.armed !== true)
            )
              throw new Error('Охрана не готова к постановке. Проверьте датчики.');
          } else {
            const item = rows(module.data.items).find((row) => row.id === action.itemId);
            const field = ['thermostats', 'tanks', 'irrigation'].includes(action.kind)
              ? 'enabled'
              : 'actual';
            if (
              !item ||
              typeof item[field] !== 'boolean' ||
              (!['thermostats', 'tanks', 'irrigation'].includes(action.kind) &&
                item.available !== true)
            )
              throw new Error('Канал недоступен. Команда не отправлена.');
          }
          notice = commandResult(
            await this.actions.command(
              action.deviceId,
              action.kind,
              action.itemId,
              action.value,
              target,
            ),
          );
        }
      } catch (error) {
        notice =
          '⚠️ ' + text(error instanceof Error ? error.message : '', 'Команда не отправлена.');
      }
    }
    return this.render(session, notice);
  }

  /** @brief Format the result of a requested scene. */
  private sceneResult(run: SceneRun): string {
    const applied = run.results.filter((result) => result.status === 'applied').length;
    const unknown = run.results.filter((result) => result.status === 'unknown').length;
    const icon = run.status === 'completed' ? '✅' : run.status === 'running' ? '⏳' : '⚠️';
    return (
      `${icon} ${text(run.name)}: ${run.status === 'running' ? 'выполняется' : run.status === 'completed' ? 'выполнен' : 'завершён с замечаниями'}. Подтверждено ${applied}/${run.results.length}.` +
      (unknown ? ` Неизвестный результат: ${unknown}; повтора нет.` : '')
    );
  }

  /** @brief Route setting edits to the active controller editor. */
  private async handleSettings(
    session: Session,
    action: SettingsAction,
    permitted: () => boolean,
  ): Promise<TelegramReply> {
    let notice: string;
    try {
      if (!this.actions.service) throw new Error('Настройка PLC недоступна.');
      notice = await handleTelegramSettings(
        session,
        action,
        {
          snapshot: () => this.actions.snapshot(),
          service: this.actions.service,
        },
        permitted,
      );
    } catch (error) {
      notice = '⚠️ ' + text(error instanceof Error ? error.message : '', 'Настройка не сохранена.');
    }
    return this.render(session, notice);
  }

  /** @brief Read boiler protection details only for the current authorized live connection. */
  private async renderBoilerProtection(
    session: Session,
    permitted: () => boolean,
  ): Promise<TelegramReply> {
    const page = session.page;
    const liveDevice = () => {
      if (page !== session.page || !permitted()) return;
      const { broker, devices } = this.actions.snapshot();
      const device = devices.find(({ id }) => id === page.deviceId);
      if (
        broker.connected &&
        device?.online &&
        device.status === 'online' &&
        device.bootId &&
        device.management?.supported &&
        device.monitoring?.heating?.fresh &&
        device.monitoring.heating.enabled
      )
        return device;
    };
    const before = liveDevice();
    if (!this.actions.service || !before) return this.render(session);
    try {
      const result = await this.actions.service(before.id, 'GET', '/controllers/heating');
      const after = liveDevice();
      if (
        result.status === 200 &&
        after?.bootId === before.bootId &&
        after?.connectionGeneration === before.connectionGeneration
      )
        return this.render(session, '', boilerProtectionLines(result.data));
    } catch {
      // Management can be busy, or the current connection may have closed during the request.
    }
    return this.render(session);
  }

  /** @brief Display available camera actions for the current selection. */
  private async renderCameras(session: Session, permitted: () => boolean): Promise<TelegramReply> {
    session.cameras = undefined;
    if (!permitted()) return this.render(session, 'Запрос устарел или доступ отозван.');
    const page = session.page;
    try {
      const cameras = await this.actions.cameras?.();
      if (page !== session.page || !permitted())
        return this.render(session, 'Запрос устарел или доступ отозван.');
      if (cameras) {
        session.cameras = cameras;
        return this.render(session);
      }
    } catch {
      // Camera access or availability can change while the hub is responding.
    }
    return this.render(session, '⚠️ Не удалось получить список камер.');
  }

  /** @brief Build bounded text and a native persistent reply keyboard from the latest snapshot. */
  private render(session: Session, notice = '', protection?: string[]): TelegramReply {
    session.actions = new Map();
    if (session.page.view !== 'cameras') session.cameras = undefined;
    const keyboard: string[][] = [];
    const lines: string[] = [];
    const headings = new Set<number>();
    const section = (title: string, ...details: string[]) => {
      lines.push('');
      headings.add(lines.length);
      lines.push(title, ...details);
    };
    const add = (label: string, action: Action) => {
      session.actions.set(label, action);
      return label;
    };
    const nav = (label: string, page: Page) => add(label, { type: 'page', page });
    const split = (labels: string[]) => {
      for (let index = 0; index < labels.length; index += 2)
        keyboard.push(labels.slice(index, index + 2));
    };
    const paginate = <T>(all: T[]): T[] => {
      const max = Math.max(0, Math.ceil(all.length / pageSize) - 1);
      session.page.page = Math.min(Math.max(0, session.page.page), max);
      const selected = all.slice(session.page.page * pageSize, (session.page.page + 1) * pageSize);
      if (max) lines.push(`Страница ${session.page.page + 1}/${max + 1}`);
      return selected;
    };
    const pages = (count: number) => {
      const row: string[] = [];
      if (session.page.page > 0)
        row.push(nav('◀️ Предыдущие', { ...session.page, page: session.page.page - 1 }));
      if ((session.page.page + 1) * pageSize < count)
        row.push(nav('Следующие ▶️', { ...session.page, page: session.page.page + 1 }));
      if (row.length) keyboard.push(row);
    };
    const historyButtons = (route: TelegramHistoryRoute) => {
      if (!this.actions.historyChart) return;
      const chart = { type: 'history-chart' as const, route };
      const prefix = route.kind === 'connection' ? '📶 Связь · ' : '📈 ';
      const suffix =
        ' · ' + tag(route.kind, route.deviceId ?? '', 'itemId' in route ? route.itemId : '');
      keyboard.push([
        add(prefix + '24 часа' + suffix, { ...chart, period: 'day' }),
        add(prefix + '7 дней' + suffix, { ...chart, period: 'week' }),
      ]);
    };
    const snapshot = this.actions.snapshot();
    const device = snapshot.devices.find((entry) => entry.id === session.page.deviceId);
    if (
      !['home', 'cameras', 'scenes', 'scheduled', 'scene'].includes(session.page.view) &&
      !device
    ) {
      session.page = home();
      session.editor = undefined;
      notice = notice || 'Устройство больше не найдено.';
    }
    if (session.page.view === 'home') {
      lines.push(
        `🏡 ${this.productName} · Умный дом`,
        snapshot.broker.connected
          ? 'Хаб подключён к локальному брокеру.'
          : '⚠️ Нет связи с локальным брокером.',
        '',
        'Устройства:',
      );
      const house = this.actions.houseStatus?.();
      if (house) {
        const enrolled = house.devices.filter((plc) => plc.configured && plc.enabled);
        const confirmed = enrolled.filter((plc) => plc.status === 'confirmed');
        const desired =
          house.desiredArmed === true
            ? 'Ушел'
            : house.desiredArmed === false
              ? 'Я дома'
              : 'режим не задан';
        const alarms = enrolled.filter((plc) => plc.online && plc.phase === 'alarm');
        lines.splice(
          2,
          0,
          `🛡 Охрана дома · ${desired} · подтверждено ${confirmed.length}/${enrolled.length}`,
          ...(alarms.length
            ? ['🚨 Тревога · ' + alarms.map((plc) => text(plc.name)).join(', ')]
            : []),
        );
      }
      const shortcuts = telegramSceneShortcuts(this.actions.scenes().definitions);
      if (shortcuts.length)
        keyboard.push(
          shortcuts.map(({ label, ...target }) =>
            add(label + '.' + sceneTag(target), { type: 'scene', ...target }),
          ),
        );
      for (const entry of paginate(snapshot.devices)) {
        lines.push(
          `${entry.online ? '🟢' : '⚫'} ${deviceName(entry)}${entry.room ? ' · ' + text(entry.room) : ''}`,
        );
        keyboard.push([
          nav(`🏡 ${deviceName(entry).slice(0, 55)} · ${tag(entry.id)}`, {
            view: 'device',
            deviceId: entry.id,
            page: 0,
          }),
        ]);
      }
      if (!snapshot.devices.length) lines.push('PLC пока не обнаружены.');
      pages(snapshot.devices.length);
      historyButtons({ kind: 'connection', deviceId: null });
      keyboard.push([
        nav('🎬 Сценарии', { view: 'scenes', page: 0 }),
        nav('🗓 По расписанию', { view: 'scheduled', page: 0 }),
      ]);
      if (this.actions.cameras && this.actions.cameraSnapshot)
        keyboard.push([nav(cameraMenu, { view: 'cameras', page: 0 })]);
    } else if (session.page.view === 'cameras') {
      lines.push(cameraMenu);
      const cameras = session.cameras;
      if (cameras) {
        if (!cameras.length) lines.push('Камеры пока не добавлены.');
        for (const camera of paginate(cameras))
          keyboard.push([
            add(`📷 ${camera.name} · ${tag('camera', camera.id)}`, {
              type: 'camera-photo',
              camera,
            }),
          ]);
        pages(cameras.length);
      }
    } else if (session.page.view === 'scenes' || session.page.view === 'scheduled') {
      const scheduled = session.page.view === 'scheduled';
      lines.push(scheduled ? '🗓 Сценарии по расписанию' : '🎬 Мгновенные сценарии');
      const all = this.actions
        .scenes()
        .definitions.filter((scene) => Boolean(scene.schedule?.enabled) === scheduled);
      split(
        paginate(all).map((scene) => {
          const target = telegramSceneTarget(scene);
          const label = `${scheduled ? (scene.schedule?.paused ? '⏸' : '🗓') : '🎬'} ${text(scene.name).slice(0, 55)} · ${sceneTag(target)}`;
          if (scheduled) {
            lines.push(`${text(scene.name)} · ${scene.schedule?.paused ? 'на паузе' : 'включён'}`);
            return nav(label, { view: 'scene', sceneId: scene.id, page: 0 });
          }
          return add(label, { type: 'scene', ...target });
        }),
      );
      if (!all.length) lines.push('Сценариев пока нет.');
      pages(all.length);
    } else if (session.page.view === 'scene') {
      const scene = this.actions
        .scenes()
        .definitions.find((row) => row.id === session.page.sceneId);
      if (!scene) lines.push('Сценарий удалён.');
      else {
        lines.push(`🗓 ${text(scene.name)}`);
        const target = telegramSceneTarget(scene);
        const schedule = scene.schedule;
        if (schedule?.enabled) {
          lines.push(`${irrigationDays(schedule.days)} · ${schedule.time} · ${schedule.timeZone}`);
          lines.push(schedule.paused ? 'Расписание приостановлено' : 'Расписание включено');
          if (this.actions.setSceneSchedule) {
            keyboard.push([
              add(
                (schedule.paused ? '▶️ Включить расписание' : '⏸ Приостановить расписание') +
                  ' · ' +
                  sceneTag(target),
                {
                  type: 'schedule',
                  ...target,
                  enabled: Boolean(schedule.paused),
                },
              ),
            ]);
          }
        }
        keyboard.push([
          add('▶️ Запустить сейчас · ' + sceneTag(target), {
            type: 'scene',
            ...target,
          }),
        ]);
      }
    } else if (device) {
      const freshDevice = snapshot.broker.connected && device.online && device.status === 'online';
      lines.push(
        `🏡 ${deviceName(device)}`,
        freshDevice ? '🟢 На связи' : '⚫ Нет свежей связи с PLC',
      );
      if (session.page.view === 'device') {
        lines.push('', 'Контроллеры:');
        const available = kinds.filter((kind) => device.controllers[kind]);
        split(
          available.map((kind) => {
            const module = device.controllers[kind]!;
            section(
              `${icons[kind]} ${titles[kind]}`,
              ...controllerModuleSummaryLines(kind, module, freshDevice && module.fresh),
            );
            return nav(`${icons[kind]} ${titles[kind]}`, {
              view: 'module',
              deviceId: device.id,
              kind,
              page: 0,
            });
          }),
        );
        const monitoring = telegramMonitoringKinds.filter((kind) => device.monitoring?.[kind]);
        split(
          monitoring.map((kind) => {
            const title = telegramMonitoringTitles[kind];
            const monitor = device.monitoring?.[kind];
            section(title, monitoringUnavailable(monitor, freshDevice) ?? 'Состояние: включено');
            return nav(title, {
              view: 'monitoring',
              deviceId: device.id,
              monitoringKind: kind,
              page: 0,
            });
          }),
        );
        if (!available.length && !monitoring.length) lines.push('Ожидаем данные контроллеров.');
        historyButtons({ kind: 'connection', deviceId: device.id });
      } else if (session.page.view === 'boiler-protection') {
        section('🛡 Защита котла', ...(protection ?? ['Нет свежих данных о защите котла.']));
      } else if (session.page.view === 'monitoring') {
        const kind = session.page.monitoringKind;
        if (kind) {
          for (const [title, ...details] of monitoringSections(
            device.monitoring,
            kind,
            freshDevice,
          ))
            section(title, ...details);
          if (kind === 'heating') {
            historyButtons({ kind: 'heating', deviceId: device.id });
            if (
              this.actions.service &&
              freshDevice &&
              device.management?.supported &&
              device.monitoring?.heating?.fresh &&
              device.monitoring.heating.enabled
            )
              keyboard.push([
                nav('🛡 Защита котла', {
                  view: 'boiler-protection',
                  deviceId: device.id,
                  page: 0,
                }),
              ]);
          }
        }
      } else {
        const kind = session.page.kind!;
        const module = device.controllers[kind];
        const fresh = freshDevice && module?.fresh === true;
        const items = rows(module?.data.items);
        const enabled = module?.data.enabled === true;
        const revision = Number(module?.data.revision);
        const canConfigure =
          fresh &&
          device.management?.supported === true &&
          this.actions.service &&
          Number.isSafeInteger(revision) &&
          revision >= 1;
        const target = {
          deviceId: device.id,
          bootId: device.bootId,
          connectionGeneration: device.connectionGeneration,
          revision,
        };
        const stateTag = (...parts: string[]) =>
          tag(
            device.id,
            kind,
            device.bootId || '',
            String(device.connectionGeneration ?? ''),
            String(revision),
            ...parts,
          );
        const binary = kind === 'sockets' || kind === 'lights';
        lines.push(`${icons[kind]} ${titles[kind]}`);
        if (session.page.view !== 'module-settings') {
          if (!module) lines.push('Нет данных модуля.');
          else if (!enabled) lines.push('⚠️ Модуль выключен');
        }
        if (session.page.view === 'module-settings') {
          section(
            '⚙️ Настройки модуля',
            canConfigure
              ? `Состояние: модуль ${enabled ? 'включён' : 'выключен'}`
              : '⚠️ Настройки модуля недоступны.',
          );
          if (canConfigure) {
            keyboard.push([
              add((enabled ? '⚙️ Выключить модуль' : '⚙️ Включить модуль') + ' · ' + stateTag(), {
                type: 'module-enabled',
                kind,
                target,
                enabled: !enabled,
              }),
            ]);
          }
        } else if (session.page.view === 'item') {
          const item = items.find((entry) => entry.id === session.page.itemId);
          if (!item) lines.push('Канал удалён. Вернитесь к контроллеру.');
          else {
            section(...controllerItemStatusLines(kind, item, fresh, enabled));
            lines.push(...controllerItemDetails(device, kind, item, fresh, enabled));
            if (session.editor) {
              renderTelegramSettings(session.editor, item, lines, keyboard, add, tag, pageSize);
            } else {
              const itemId = String(item.id);
              const suffix = ' · ' + stateTag(itemId);
              if (
                kind === 'leaks' &&
                fresh &&
                device.management?.supported &&
                this.actions.service
              ) {
                keyboard.push([
                  add('🔒 Перекрыть воду' + suffix, {
                    type: 'leak-valve',
                    ...target,
                    itemId,
                    open: false,
                  }),
                ]);
                if (
                  validLeakRevision(module?.data.revision) &&
                  leakStatus(item, fresh, enabled).canOpen
                )
                  keyboard.push([
                    add(
                      (session.confirmLeak ? 'Подтвердить открытие воды' : '🔓 Открыть воду') +
                        ' · ' +
                        stateTag(itemId, String(item.closeSequence), String(item.latched)),
                      {
                        type: 'leak-valve',
                        ...target,
                        itemId,
                        open: true,
                        closeSequence: item.closeSequence,
                        latched: item.latched === true,
                        confirmed: session.confirmLeak,
                      },
                    ),
                  ]);
              }
              if (kind === 'meteo' && this.actions.meteoChart) {
                const chart = { type: 'meteo-chart' as const, deviceId: device.id, itemId };
                keyboard.push([
                  add('📈 24 часа' + suffix, { ...chart, period: 'day' }),
                  add('📈 7 дней' + suffix, { ...chart, period: 'week' }),
                ]);
              }
              if (kind === 'thermostats') historyButtons({ kind, deviceId: device.id, itemId });
              if (
                binary &&
                fresh &&
                enabled &&
                item.available === true &&
                typeof item.actual === 'boolean'
              ) {
                keyboard.push([
                  add((item.actual ? '⚪ Выключить' : '🟢 Включить') + suffix, {
                    type: 'set',
                    ...target,
                    kind,
                    itemId,
                    value: !item.actual,
                  }),
                ]);
              }
              if (kind === 'thermostats' || kind === 'tanks' || kind === 'irrigation') {
                const targetName =
                  kind === 'tanks' ? ' мониторинг' : kind === 'irrigation' ? ' правило' : '';
                if (fresh && enabled)
                  keyboard.push([
                    add('🟢 Включить' + targetName + suffix, {
                      type: 'set',
                      ...target,
                      kind,
                      itemId,
                      value: true,
                    }),
                    add('⚪ Выключить' + targetName + suffix, {
                      type: 'set',
                      ...target,
                      kind,
                      itemId,
                      value: false,
                    }),
                  ]);
                if (canConfigure)
                  keyboard.push([
                    add('⚙️ Настроить' + suffix, {
                      type: 'settings',
                      kind,
                      target: { ...target, itemId },
                    }),
                  ]);
              }
            }
          }
        } else {
          if (module && fresh && enabled)
            lines.push(...controllerModuleDetails(kind, module, fresh));
          if (kind === 'security' && fresh && enabled) {
            const suffix = ' · ' + stateTag();
            keyboard.push([
              add('🛡 Поставить на охрану' + suffix, {
                type: 'set',
                ...target,
                kind,
                itemId: 'alarm',
                value: true,
              }),
              add('🔓 Снять охрану' + suffix, {
                type: 'set',
                ...target,
                kind,
                itemId: 'alarm',
                value: false,
              }),
            ]);
          } else if (binary && fresh && enabled && !session.page.details)
            keyboard.push([
              add('🟢 Вкл все · ' + stateTag(), {
                type: 'batch',
                ...target,
                kind,
                value: true,
              }),
              add('⚪ Выкл все · ' + stateTag(), {
                type: 'batch',
                ...target,
                kind,
                value: false,
              }),
            ]);
          split(
            paginate(items).map((item) => {
              section(...controllerItemStatusLines(kind, item, fresh, enabled));
              const icon =
                kind === 'sockets' || kind === 'lights'
                  ? !fresh || item.available !== true
                    ? '⚫'
                    : item.actual === true
                      ? '🟢'
                      : '⚪'
                  : icons[kind];
              const label = `${icon} ${itemName(item).slice(0, 55)} · ${stateTag(String(item.id))}`;
              return binary &&
                !session.page.details &&
                fresh &&
                enabled &&
                item.available === true &&
                typeof item.actual === 'boolean'
                ? add(label, {
                    type: 'set',
                    ...target,
                    kind,
                    itemId: String(item.id),
                    value: !item.actual,
                  })
                : nav(label, {
                    view: 'item',
                    deviceId: device.id,
                    kind,
                    itemId: String(item.id),
                    page: 0,
                  });
            }),
          );
          if (!items.length) lines.push('Каналы не добавлены.');
          pages(items.length);
          if (canConfigure)
            keyboard.push([nav('⚙️ Настройки', { ...session.page, view: 'module-settings' })]);
          if (binary) {
            const details = Boolean(session.page.details);
            keyboard.push([
              nav(details ? '⚡ Быстрое управление' : 'ℹ️ Подробности каналов', {
                ...session.page,
                details: !details,
                page: 0,
              }),
            ]);
          }
        }
      }
    }
    if (session.page.view !== 'home') {
      const back =
        session.page.view === 'item'
          ? {
              view: 'module' as const,
              deviceId: session.page.deviceId,
              kind: session.page.kind,
              details: session.page.kind === 'sockets' || session.page.kind === 'lights',
              page: 0,
            }
          : session.page.view === 'module-settings'
            ? { ...session.page, view: 'module' as const }
            : session.page.view === 'boiler-protection'
              ? {
                  view: 'monitoring' as const,
                  deviceId: session.page.deviceId,
                  monitoringKind: 'heating' as const,
                  page: 0,
                }
              : session.page.view === 'module' || session.page.view === 'monitoring'
                ? { view: 'device' as const, deviceId: session.page.deviceId, page: 0 }
                : session.page.view === 'scene'
                  ? { view: 'scheduled' as const, page: 0 }
                  : home();
      keyboard.push([nav('⬅️ Назад', back), '🏠 Главное']);
    }
    keyboard.push(['🔄 Обновить']);
    if (!notice && session.lastRun) {
      const run = this.actions.scenes().runs.find((entry) => entry.id === session.lastRun);
      if (run) notice = this.sceneResult(run);
    }
    return {
      text: formatTelegramMessage(lines, notice, headings),
      parse_mode: 'HTML',
      reply_markup: {
        keyboard,
        resize_keyboard: true,
        is_persistent: true,
        one_time_keyboard: false,
      },
    };
  }
}
