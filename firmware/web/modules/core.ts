/**
 * @file core.ts
 * @brief Shared service UI state, API boundary and DOM primitives.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
import { securitySensorIcon } from './security.ts';

/** @brief Initialize shared session state, request helpers and UI primitives. */
export function createCoreUI(context: { showLogin: (message: string) => void }) {
  /** @brief Resolve a required control from the static page template. */
  function byId<E extends HTMLElement = HTMLElement>(id: string) {
    return document.getElementById(id) as E;
  }

  const productName = document.querySelector('h1')!.textContent.trim();

  // The hub injects only a same-origin, per-device service endpoint into its copied UI.
  const configuredApiBase =
    document.querySelector<HTMLMetaElement>('meta[name="fcplcn-api-base"]')?.content || '';
  const apiBase =
    /^\/api\/v1\/(?:homes\/[a-zA-Z0-9_-]{1,96}\/hub\/)?devices\/[a-zA-Z0-9_-]{1,96}\/service$/.test(
      configuredApiBase,
    )
      ? configuredApiBase
      : '/api/v1';
  const hubEmbedded =
    apiBase !== '/api/v1' &&
    document.querySelector<HTMLMetaElement>('meta[name="fcplcn-hub-embedded"]')?.content === 'true';

  const backupSizeLimit = 32 * 1024;
  // The initial configuration pins the local page to a single PLC boot, even across tabs.
  let localBootId = '';

  /** @brief Session-scoped UI state; runtime freshness and unsaved settings are independent. */
  const state: T.State = {
    authenticated: false,
    config: null,
    dirty: new Set(),
    formEdits: new Map(),
    timer: null,
    polling: false,
    noticeKey: '',
    networkChangedAt: 0,
    profiles: [],
    profilesLoaded: false,
    profilesLoading: false,
    hardwareSaving: false,
    hardwareStatus: null,
    sessionVersion: 0,
    activeTab: 'network',
    networkView: 'list',
    backupDocument: null,
    backupFilename: '',
    backupBusy: '',
    backupReadVersion: 0,
    ioSnapshot: null,
    ioFresh: false,
    ioTimer: null,
    ioGeneration: 0,
    ioPending: null,
    ioActionBusy: false,
    ioActionId: '',
    ioRelayErrors: new Map(),
    ioUncertainRelays: new Set(),
    controllersView: '',
    controllersTimer: null,
    controllersGeneration: 0,
    controllersPending: null,
    controllersLoadError: '',
    controllersBusy: false,
    controllersAction: null,
    controllerResources: [],
    meteoScans: new Map(),
    meteoScanQueue: new Map(),
  };

  const controllers: T.Model[] = (
    [
      {
        id: 'sockets',
        data: 'socket',
        title: 'Розетки',
        singular: 'Розетка',
        object: 'розетку',
        genitive: 'розетки',
        plural: 'розеток',
        empty: 'Розетки ещё не добавлены',
        dirtyKey: 'controllers',
      },
      {
        id: 'lights',
        data: 'light',
        title: 'Свет',
        singular: 'Светильник',
        object: 'светильник',
        genitive: 'светильника',
        plural: 'светильников',
        empty: 'Светильники ещё не добавлены',
        dirtyKey: 'lights',
      },
      {
        id: 'meteo',
        data: 'meteo',
        title: 'Метео',
        singular: 'Датчик',
        object: 'датчик',
        empty: 'Датчики ещё не добавлены',
        dirtyKey: 'meteo',
        isMeteo: true,
      },
      {
        id: 'power',
        data: 'power',
        title: 'Электричество',
        singular: 'Линия',
        object: 'линию',
        empty: 'Линии электропитания ещё не добавлены',
        dirtyKey: 'power',
        isPower: true,
      },
      {
        id: 'thermostats',
        data: 'thermostat',
        title: 'Термостат',
        singular: 'Термостат',
        object: 'термостат',
        empty: 'Термостаты ещё не добавлены',
        dirtyKey: 'thermostats',
        isThermostat: true,
      },
      {
        id: 'heating',
        title: 'Отопление',
        dirtyKey: 'heating',
        isHeating: true,
      },
      {
        id: 'irrigation',
        data: 'irrigation',
        title: 'Полив',
        singular: 'Правило',
        object: 'правило',
        empty: 'Правила полива ещё не добавлены',
        dirtyKey: 'irrigation',
        isIrrigation: true,
      },
      {
        id: 'tanks',
        data: 'tank',
        title: 'Баки',
        singular: 'Бак',
        object: 'бак',
        empty: 'Баки ещё не добавлены',
        dirtyKey: 'tanks',
        isTank: true,
      },
      {
        id: 'buttons',
        data: 'button',
        title: 'Кнопки',
        singular: 'Кнопка',
        object: 'кнопку',
        empty: 'Кнопки ещё не добавлены',
        dirtyKey: 'buttons',
        isButtons: true,
        buttonTargets: [],
      },
      {
        id: 'leaks',
        data: 'leak',
        title: 'Защита от протечки',
        singular: 'Зона',
        object: 'зону защиты',
        empty: 'Зоны защиты ещё не добавлены',
        dirtyKey: 'leaks',
        isLeaks: true,
      },
      {
        id: 'security',
        data: 'security',
        title: 'Охрана',
        singular: 'Датчик охраны',
        object: 'датчик охраны',
        empty: 'Датчики охраны ещё не добавлены',
        dirtyKey: 'security',
        isSecurity: true,
      },
    ] as const
  ).map((model) => ({
    ...model,
    snapshot: null,
    draft: [],
    baseRevision: null,
    baseItems: '',
    loaded: false,
    fresh: false,
    errors: new Map(),
    uncertain: new Set<string>(),
    conflict: false,
    notice: '',
    noticeKind: '',
  })) as T.Model[];

  class ApiError extends Error {
    readonly status: number;
    /** @brief Retain the HTTP status alongside the service message for the PLC interface. */
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }

  /** @brief Ignore replies from a session that ended while a request was in flight. */
  const currentSession = (version: number) =>
    state.authenticated && version === state.sessionVersion;

  /** @brief Keep the standalone PLC URL reloadable without adding entries to browser history. */
  function syncPageLocation() {
    if (hubEmbedded || !state.authenticated) return;
    const view = (state.activeTab === 'controllers' && state.controllersView) || state.activeTab;
    const rule = view === 'irrigation' && state.initialIrrigationRule;
    const hash = view === 'network' ? '' : `#${view}${rule ? '/' + rule : ''}`;
    if (window.location.hash === hash) return;
    const url = new URL(window.location.href);
    url.hash = hash;
    window.history.replaceState(window.history.state, '', url);
  }

  /** @brief Present the current page-level status or error. */
  function notice(message: string, kind = '', key = '') {
    const el = byId('notice');
    el.textContent = message;
    el.className = `notice ${kind}`.trim();
    el.hidden = !message;
    state.noticeKey = key;
  }

  /**
   * @brief Fetch JSON with a bounded timeout and cookie authentication.
   * @note Callers retain their session/generation token before applying asynchronous replies.
   */
  async function request<Result>(
    path: string,
    options: RequestInit,
    authRequired: boolean,
  ): Promise<Result> {
    const sessionVersion = state.sessionVersion;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), hubEmbedded ? 12000 : 10000);
    try {
      const response = await fetch(`${apiBase}${path}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...options,
        headers: {
          Accept: 'application/json',
          ...(authRequired && localBootId && { 'X-FCPLCn-Boot': localBootId }),
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.method &&
          options.method !== 'GET' &&
          document.querySelector<HTMLMetaElement>('meta[name="fcplcn-csrf-token"]')?.content
            ? {
                'X-FCPLCN-CSRF': document.querySelector<HTMLMetaElement>(
                  'meta[name="fcplcn-csrf-token"]',
                )!.content,
              }
            : {}),
          ...options.headers,
        },
        signal: controller.signal,
      });
      let data;
      try {
        data = await response.json();
      } catch (_) {
        data = {};
      }
      if (!response.ok) {
        if (
          response.status === 401 &&
          authRequired &&
          state.authenticated &&
          sessionVersion === state.sessionVersion
        ) {
          context.showLogin('Сессия завершена. Войдите в контроллер снова.');
        }
        throw new ApiError(data.error || `Ошибка HTTP ${response.status}`, response.status);
      }
      if (
        !hubEmbedded &&
        !authRequired &&
        path === '/config' &&
        sessionVersion === state.sessionVersion
      )
        localBootId = response.headers.get('X-FCPLCn-Boot') || '';
      if (hubEmbedded && path === '/user' && options.method === 'POST') {
        // A PLC account change ends its service session; hub authorization remains independent.
        window.setTimeout(() => window.location.reload(), 0);
      }
      return data;
    } catch (cause) {
      const error = serviceError(cause);
      if (error instanceof ApiError) throw error;
      if (error.name === 'AbortError')
        throw new ApiError('Контроллер не ответил вовремя. Проверьте подключение.', 0);
      throw new ApiError('Нет связи с контроллером. Проверьте подключение и адрес.', 0);
    } finally {
      window.clearTimeout(timeout);
    }
  }

  const api = <P extends string>(path: P, options: RequestInit = {}, authRequired = true) =>
    request<T.Reply<P>>(path, options, authRequired);
  const post = <P extends string>(
    path: P,
    data: unknown,
    authRequired = true,
  ): Promise<T.Command<P>> =>
    request<T.Command<P>>(path, { method: 'POST', body: JSON.stringify(data) }, authRequired);

  const value = (id: string) => byId<HTMLInputElement>(id).value.trim();

  const checked = (id: string) => byId<HTMLInputElement>(id).checked;

  const text = (id: string, valueToShow: unknown) => {
    byId(id).textContent =
      valueToShow === undefined || valueToShow === null || valueToShow === ''
        ? '—'
        : String(valueToShow);
  };

  const onOff = (enabled: boolean) => (enabled ? 'Включён' : 'Выключен');

  /** @brief Show a validation or driver error beside its associated field. */
  function fieldError(id: string, message: unknown, prefix: string) {
    const element = byId(id);
    const actual = typeof message === 'string' ? message.trim() : '';
    element.textContent = actual ? `${prefix}: ${actual}` : '';
    element.hidden = !actual;
  }

  const gpioLabel = (gpio: number) =>
    Number.isInteger(gpio) && gpio >= 0 ? `GPIO ${gpio}` : 'GPIO —';

  const i2cAddress = (address: number) =>
    Number.isInteger(address) && address >= 0 && address <= 127
      ? `0x${address.toString(16).toUpperCase().padStart(2, '0')}`
      : '—';

  const errorMessage = (error: unknown) => (typeof error === 'string' ? error.trim() : '');

  /** @brief Create a typed DOM element and insert its label as plain text. */
  function hardwareElement<Tag extends keyof HTMLElementTagNameMap>(
    tag: Tag,
    className?: string,
    content?: string,
  ) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content !== undefined) element.textContent = content;
    return element;
  }

  /** @brief Reuse decorative local SVG symbols without treating API labels as HTML. */
  function iconHeading(
    element: HTMLElement,
    label: string,
    name: string,
    small = false,
    tone = '',
  ) {
    let svg = element.querySelector<SVGSVGElement>(':scope > svg.ui-icon');
    let caption = element.querySelector('.icon-label');
    if (!svg || !caption) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'use'));
      caption = hardwareElement('span', 'icon-label');
      element.replaceChildren(svg, caption);
    }
    element.classList.add('icon-heading');
    svg.setAttribute('class', `ui-icon${small ? ' small' : ''}${tone ? ` ${tone}` : ''}`);
    svg.dataset.icon = name;
    svg.querySelector('use')!.setAttribute('href', `#icon-${name}`);
    if (caption.textContent !== label) caption.textContent = label;
  }

  /** @brief Select the icon for a controller type. */
  function controllerIcon(model: T.Model, item?: T.Item) {
    if (model.isSecurity)
      return {
        name: item ? securitySensorIcon(item.sensorType) : 'security',
        tone: '',
      };
    if (model.isMeteo)
      return {
        name: item?.sensorType
          ? ['onewire', 'ntc10k'].includes(item.sensorType)
            ? item.sensorType
            : 'dht22'
          : 'weather',
        tone: '',
      };
    if (model.isIrrigation) return { name: 'irrigation', tone: 'sensor' };
    if (model.isButtons) return { name: 'push-button', tone: '' };
    if (model.isTank) return { name: 'tank', tone: 'sensor' };
    if (model.isLeaks) return { name: 'leak', tone: 'sensor' };
    if (model.isPower) return { name: 'power-line', tone: '' };
    if (model.isThermostat) return { name: item?.mode || 'probe', tone: item?.mode || '' };
    return { name: model.id === 'lights' ? 'light' : 'plug', tone: '' };
  }

  /** @brief Create a prominent controller visual; actions use native keyboard-accessible buttons. */
  function createControllerVisual({ interactive = false, onActivate }: T.VisualOptions = {}) {
    const visual = hardwareElement(interactive ? 'button' : 'div', 'controller-visual');
    visual.dataset.controllerVisual = '';
    if (visual instanceof HTMLButtonElement) {
      visual.type = 'button';
      visual.disabled = true;
      visual.setAttribute('aria-pressed', 'mixed');
      if (typeof onActivate === 'function') visual.addEventListener('click', onActivate);
    } else visual.setAttribute('role', 'group');
    const number = hardwareElement('span', 'controller-visual-number');
    number.setAttribute('aria-hidden', 'true');
    const art = hardwareElement('span', 'controller-visual-art');
    art.setAttribute('aria-hidden', 'true');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 128 128');
    svg.setAttribute('class', 'controller-visual-icon');
    svg.setAttribute('focusable', 'false');
    svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'use'));
    art.append(svg);
    const copy = hardwareElement('span', 'controller-visual-copy');
    copy.append(
      hardwareElement('span', 'controller-visual-caption'),
      hardwareElement('span', 'controller-visual-detail'),
    );
    visual.append(number, art, copy);
    return visual;
  }

  /** @brief Render confirmed visual state without replacing nested readings or trusted settings. */
  function renderControllerVisual(
    visual: HTMLElement,
    {
      icon = 'plug',
      tone = 'power',
      state: visualState = 'unknown',
      pending = false,
      disabled = false,
      pressed = 'mixed',
      label = '',
      caption = '',
      detail = '',
      number = '',
    }: T.Visual = {},
  ) {
    const icons = [
      'plug',
      'light',
      'dht22',
      'onewire',
      'ntc10k',
      'rs485',
      'heating',
      'heating-boiler',
      'heating-pump',
      'power-single',
      'power-three',
      'cooling',
      'security',
      'security-alarm',
      'irrigation',
      'leak',
      'push-button',
      'door',
      'window',
      'hatch',
      'motion',
    ];
    const iconName = icons.includes(icon) ? icon : 'plug';
    visual.dataset.state = ['on', 'off', 'standby', 'unknown', 'error'].includes(visualState)
      ? visualState
      : 'unknown';
    visual.dataset.tone = ['power', 'light', 'sensor', 'heating', 'cooling', 'security'].includes(
      tone,
    )
      ? tone
      : 'power';
    visual.setAttribute('aria-busy', String(Boolean(pending)));
    if (label) visual.setAttribute('aria-label', label);
    else visual.removeAttribute('aria-label');
    if (visual instanceof HTMLButtonElement) {
      visual.disabled = Boolean(disabled || pending);
      visual.setAttribute('aria-pressed', typeof pressed === 'boolean' ? String(pressed) : 'mixed');
    }
    const svg = visual.querySelector<SVGSVGElement>('.controller-visual-icon')!;
    svg.dataset.icon = iconName;
    svg.querySelector('use')!.setAttribute('href', `#visual-${iconName}`);
    for (const [field, value] of Object.entries({ caption, detail, number })) {
      const element = visual.querySelector<HTMLElement>(`.controller-visual-${field}`)!;
      const content = value === undefined || value === null ? '' : String(value);
      if (element.textContent !== content) element.textContent = content;
      element.hidden = !content;
    }
  }

  /** @brief Render a native picker with optional groups without disturbing unchanged options. */
  function groupedOptions(
    select: HTMLSelectElement,
    entries: T.OptionEntry[],
    selected: string,
    placeholder: string,
  ) {
    const signature = JSON.stringify([entries, placeholder]);
    if (select.dataset.options !== signature) {
      select.replaceChildren(new Option(placeholder, ''));
      const groups = new Map();
      for (const entry of entries) {
        const option = new Option(entry.label, entry.id);
        option.disabled = Boolean(entry.disabled);
        if (!entry.group) {
          select.add(option);
          continue;
        }
        if (!groups.has(entry.group)) {
          const group = document.createElement('optgroup');
          group.label = entry.group;
          select.append(group);
          groups.set(entry.group, group);
        }
        groups.get(entry.group).append(option);
      }
      select.dataset.options = signature;
    }
    if (select.value !== selected) select.value = selected;
  }

  return {
    byId,
    productName,
    backupSizeLimit,
    state,
    controllers,
    ApiError,
    currentSession,
    syncPageLocation,
    notice,
    api,
    post,
    value,
    checked,
    text,
    onOff,
    fieldError,
    gpioLabel,
    i2cAddress,
    errorMessage,
    hardwareElement,
    groupedOptions,
    iconHeading,
    controllerIcon,
    createControllerVisual,
    renderControllerVisual,
  };
}
