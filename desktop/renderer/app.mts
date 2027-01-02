/**
 * @file app.mts
 * @brief Session, navigation and dashboard rendering in Home.
 */
import type { State, Home, User, Account, Channel, WireObject, Notice } from '../model.js';
import { icon } from './icons.mjs';
import { initUpdates } from './updates.mjs';
import { climate } from './climate.mjs';
import { showLocalHub } from './local-hub.mjs';
import { openSecurity, refreshSecurity } from './security.mjs';
import { openTemperature, closeTemperature } from './temperature.mjs';
import { preferences, playTone, enroll, initialPassword } from './preferences.mjs';
import {
  objects,
  loadOverview,
  analytics,
  loadReport,
  changeReport,
  exportReport,
} from './insights.mjs';
import {
  mountTiles,
  unmountTiles,
  TilePages,
  moveTile,
  mountAvatarEditor,
  thermostatDisplay,
  readAvatar,
} from './tiles.js';
import {
  login,
  updateButton,
  heading,
  avatar,
  tabAllowed,
  notificationButton,
  footer,
  dashboard,
  visibleDevices,
  reconcileFilters,
  homePicker,
  hero,
  canEditIllustration,
  illustrationGallery,
  people,
  sceneList,
  events,
  empty,
  esc,
  fmt,
  fmtSetpoint,
  roleName,
  symbol,
  tone,
  stateLabel,
  time,
} from './views.mjs';

const cloud = window.homeCloud;
const preview = cloud.config.preview ? await import('./demo.mjs') : undefined;
const root = document.querySelector<HTMLElement>('#app')!;
const dialog = document.querySelector<HTMLDialogElement>('#dialog')!;
const toast = document.querySelector<HTMLElement>('#toast')!;
type ChannelDetails = Pick<Channel, 'id' | 'commandBase' | 'closeBase'> & {
  home: string;
  title: string;
  body: string;
};
let state: State | null,
  pager: TilePages<Channel> | undefined,
  poll: ReturnType<typeof setTimeout>,
  notice: ReturnType<typeof setTimeout>,
  lastOrigin = '',
  confirmAction: (() => unknown) | undefined,
  details: ChannelDetails | undefined,
  generation = 0,
  working = false;
const pages: Record<string, (s: State) => string> = {
  objects,
  analytics,
  thermo: climate,
  users: people,
  scenes: sceneList,
  events,
  cameras: (s: State) => `<div data-home-cameras>${homePicker(s)}</div>`,
};
const managementTabs = new Set(['admin', 'profile', 'notifications']);
type Panel = { key: string; controller: AbortController; unmount?: () => void };
type CameraPanel = { home: Home; user: User; unmount?: () => void };
type LoginForm = HTMLFormElement & {
  elements: HTMLFormControlsCollection & Record<string, HTMLInputElement>;
};
const panelTab = (s: State) =>
  !s.demo && (managementTabs.has(s.tab) || ['scenes', 'controllers', 'events'].includes(s.tab));
let panel: Panel | undefined;
/** @brief Dispose of the active administration panel. */
function closePanel() {
  const previous = panel;
  panel = undefined;
  previous?.controller.abort();
  previous?.unmount?.();
}
/** @brief Update the notification counter for this session. */
function setUnread(s: State, count: number) {
  if (s !== state || !Number.isSafeInteger(count) || count < 0 || count === s.unread) return;
  s.unread = count;
  const bell = root.querySelector<HTMLElement>('.bell')!;
  if (bell) bell.outerHTML = notificationButton(s);
}
/** @brief Identify the panel and account whose view can be reused. */
function panelIdentity(s: State) {
  return JSON.stringify([
    s.tab,
    s.home?.id,
    s.homes,
    s.user.id,
    s.user.isAdmin,
    s.user.notificationsEnabled,
  ]);
}
/** @brief Load the requested administration panel into its host. */
async function showPanel(s: State, container: HTMLElement) {
  const page: Panel = (panel = { key: panelIdentity(s), controller: new AbortController() });
  const current = () => panel === page && state === s && container.isConnected;
  const expired = () => {
    if (current()) handleFailure({ code: 'SESSION_EXPIRED' });
  };
  try {
    const { mount } = managementTabs.has(s.tab)
      ? await import('./admin.js')
      : await import('./panels.js');
    if (!current()) return;
    page.unmount = mount(container, {
      tab: s.tab,
      home: s.home,
      homes: s.homes,
      user: s.user,
      origin: s.origin,
      api: s.api,
      signal: page.controller.signal,
      expired,
      adminSection: s.adminSection,
      onSection(value: string) {
        if (current()) s.adminSection = value;
      },
      back() {
        if (current()) navigate('dashboard');
      },
      async account() {
        const { user } = await s.api.refreshAccount();
        if (!current()) throw new DOMException('Страница закрыта', 'AbortError');
        if (s.user.isAdmin !== user.isAdmin) await refresh(true);
        else {
          s.user = user;
          loadAvatar(s);
          root.querySelector<HTMLElement>('.top')!.outerHTML = heading(s);
        }
        return user;
      },
      refresh(homeId?: string) {
        if (current()) return refresh(true, homeId);
      },
      unread(count: number) {
        if (current()) setUnread(s, count);
      },
      notify(...args) {
        if (current()) notify(...args);
      },
      status(online) {
        if (!current()) return;
        s.panelOnline = online;
        root.querySelector<HTMLElement>('footer')!.outerHTML = footer(s);
      },
    });
  } catch (cause) {
    const error = cause as Error & { code?: string };
    if (current()) {
      closePanel();
      container.innerHTML = empty('Раздел недоступен', errorMessage(error), 'alert');
    }
  }
}
let cameras: CameraPanel | undefined;

/** @brief Dispose of active camera streams when leaving the view. */
function closeCameras() {
  cameras?.unmount?.();
  cameras = undefined;
}

/** @brief Attach the camera view to the selected home. */
async function showCameras(s: State, container: HTMLElement) {
  const page: CameraPanel = { home: s.home, user: s.user };
  cameras = page;
  const current = () =>
    s === state && s.home?.id === page.home.id && cameras === page && container.isConnected;
  try {
    const { mountCameras } = await import('./cameras.js');
    if (!current()) return;
    page.unmount = mountCameras(container, {
      home: page.home,
      api: s.api,
      expired: () => {
        if (current()) handleFailure({ code: 'SESSION_EXPIRED' });
      },
      notify: (...args) => {
        if (s === state) notify(...args);
      },
      status: (connected) => {
        if (!current()) return;
        s.cameraOnline = connected;
        s.stamp = Date.now();
        root.querySelector<HTMLElement>('footer')!.outerHTML = footer(s);
      },
    });
  } catch {
    if (current())
      container.innerHTML = empty(
        'Не удалось открыть камеры',
        'Перезапустите приложение.',
        'alert',
      );
  }
}
const titles: Record<string, string> = {
  thermo: 'Климат',
  users: 'Доступ к домам',
  scenes: 'Сценарии',
  events: 'События',
};
document.title = cloud.product.name + ' Home';

/** @brief Display a transient status message in the current window. */
function notify(text: string, failed = false) {
  clearTimeout(notice);
  toast.hidden = false;
  toast.classList.toggle('failed', failed);
  toast.textContent = text;
  notice = setTimeout(() => (toast.hidden = true), 4200);
}
/** @brief Show an application dialog with an optional confirmation action. */
function modal(title: string, body: string, handler?: () => unknown) {
  details = undefined;
  confirmAction = handler;
  dialog.innerHTML = `<div class="row modal-head"><h2 id="modal-title">${esc(title)}</h2><button class="bare" data-action="close" aria-label="Закрыть">${icon('close')}</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
}
/** @brief Switch the form between stored and typed credentials. */
function setSavedPassword(form: LoginForm, saved: boolean) {
  form.toggleAttribute('data-saved', saved);
  form.elements.password.placeholder = saved
    ? '••••••••  Пароль сохранён'
    : form.elements.username.value === 'admin'
      ? 'Для нового облака оставьте пустым'
      : 'Пароль';
  form.querySelector<HTMLButtonElement>('[data-action=eye]')!.hidden = saved;
}

/** @brief Close the current workspace and prefill the sign-in form from saved login hints. */
function signIn() {
  closeTemperature();
  document
    .querySelectorAll<HTMLDialogElement>('dialog.home-form[open]')
    .forEach((form) => form.close());
  closePanel();
  closeCameras();
  pager?.dispose();
  pager = undefined;
  generation++;
  state = null;
  working = false;
  clearTimeout(poll);
  toast.hidden = true;
  if (dialog.open) dialog.close();
  unmountTiles(root.querySelector<HTMLElement>('.devices')!);
  root.innerHTML = login(lastOrigin);
  const form = root.querySelector<LoginForm>('#login')!;
  setSavedPassword(form, false);
  const forget = form.querySelector<HTMLButtonElement>('[data-action=forget-login]')!;
  function remember(enabled: boolean, restore = true) {
    form.elements.remember.checked = enabled;
    form.elements.restore.disabled = !enabled;
    form.elements.restore.checked = enabled && restore;
  }
  form.elements.remember.onchange = () => remember(form.elements.remember.checked);
  let edited = false;
  form.oninput = ({ target }) => {
    if (!(target instanceof HTMLInputElement)) return;
    edited = true;
    if (target.name === 'origin' && form.hasAttribute('data-saved'))
      form.elements.username.value = form.elements.username.defaultValue;
    if (['origin', 'username', 'password'].includes(target.name)) {
      setSavedPassword(form, false);
      form.elements.totp.value = '';
      form.querySelector<HTMLElement>('#otp')!.hidden = form.elements.totp.disabled = true;
      form.querySelector<HTMLElement>('[role=alert]')!.hidden = true;
    }
  };
  forget.onclick = async () => {
    if (working) return;
    form.inert = true;
    try {
      await cloud.forgetLogin();
      form.reset();
      form.elements.origin.value = lastOrigin;
      remember(false);
      setSavedPassword(form, false);
      forget.hidden = true;
      form.querySelector<HTMLElement>('[role=alert]')!.hidden = true;
      form.querySelector<HTMLElement>('#otp')!.hidden = form.elements.totp.disabled = true;
    } catch (cause) {
      const error = cause as Error & { code?: string };
      notify(errorMessage(error), true);
    } finally {
      form.inert = false;
      form.elements.username.focus();
    }
  };
  if (preview) return;
  cloud
    .loginHint()
    .then((hint: WireObject) => {
      if (!form.isConnected || edited || working) return;
      if (hint.origin) lastOrigin = form.elements.origin.value = hint.origin;
      remember(hint.remember, hint.restore ?? true);
      if (hint.saved) {
        form.elements.username.value = hint.username;
        setSavedPassword(form, true);
        forget.hidden = false;
      }
    })
    .catch((error: Notice) => {
      if (form.isConnected) {
        forget.hidden = false;
        notify(errorMessage(error), true);
      }
    });
}
/** @brief Initialize the dashboard for the authenticated account. */
function showSession({
  user,
  homes,
  api,
  origin = lastOrigin,
  homeId,
  passwordPrompt,
}: Account & { api?: State['api'] }) {
  if (passwordPrompt) {
    initialPassword({ user, homes, origin }, showSession, async () => {
      try {
        await cloud.logout();
      } finally {
        signIn();
      }
    });
    return;
  }
  clearTimeout(notice);
  toast.hidden = true;
  const demo = !!api;
  state = {
    user,
    homes,
    home: homes.find((h) => h.id === homeId) ?? homes[0],
    homesStamp: Date.now(),
    layouts: new Map(),
    filteredPosition: 0,
    tab: !demo && !homeId && homes.length > 1 ? 'objects' : 'dashboard',
    api: api || cloud,
    demo,
    origin,
    host: demo ? '' : new URL(origin).host,
    filter: 'Все',
    room: '',
    hours: 24,
    history: null,
    loading: true,
  };
  render();
  loadAvatar(state);
  refresh();
}
/** @brief Choose a user-facing message for a failed operation. */
function errorMessage(reason: unknown) {
  return (reason as Notice)?.message || 'Проверьте подключение к облаку.';
}
root.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target as LoginForm;
  if (working || form.id !== 'login') return;
  const feedback = form.querySelector<HTMLElement>('[role=alert]')!;
  feedback.hidden = true;
  const payload: WireObject = Object.fromEntries(new FormData(form));
  payload.remember = form.elements.remember.checked;
  payload.restore = payload.remember && form.elements.restore.checked;
  payload.useSaved = form.hasAttribute('data-saved');
  payload.origin = payload.origin.trim();
  if (!payload.origin.includes('://')) payload.origin = 'https://' + payload.origin;
  try {
    const url = new URL(payload.origin);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      throw Error();
    lastOrigin = payload.origin = url.origin;
  } catch {
    feedback.textContent = 'Укажите HTTPS-адрес облака без пути, например https://cloud.example.ru';
    feedback.hidden = false;
    return;
  }
  working = true;
  form.inert = true;
  const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  submit.textContent = 'Подключаемся…';
  try {
    const result = await cloud.login(payload);
    working = false;
    form.reset();
    showSession(result);
    if (result.warning) notify(result.warning, true);
  } catch (cause) {
    const error = cause as Error & { code?: string };
    if (
      error.code === 'PASSWORD_REQUIRED' ||
      (error.code === 'INVALID_LOGIN' && form.elements.totp.disabled)
    ) {
      setSavedPassword(form, false);
    }
    if (error.code === 'TOTP_REQUIRED') {
      form.querySelector<HTMLElement>('#otp')!.hidden = false;
      form.elements.totp.disabled = false;
      form.elements.totp.required = true;
    }
    feedback.textContent = errorMessage(error);
    feedback.hidden = false;
    submit.innerHTML = 'Войти ' + icon('arrow');
    form.inert = false;
    if (!form.elements.totp.disabled) form.elements.totp.focus();
    working = false;
  }
});

/** @brief Find the saved tile order for one home. */
function layoutFor(s: State, home: string) {
  if (!s.layouts.has(home)) s.layouts.set(home, { order: [], revision: 0, stamp: 0, request: 0 });
  return s.layouts.get(home)!;
}
/** @brief Load tile order while ignoring superseded requests. */
async function loadLayout(s: State, home: string, force: boolean) {
  const layout = layoutFor(s, home);
  if (layout.saving || (!force && Date.now() - layout.stamp < 60000)) return;
  const seq = ++layout.request;
  const [remote, position] = await Promise.allSettled([
    s.api.tileLayout(home),
    layout.position ?? s.api.tilePosition(home),
  ]);
  if (seq !== layout.request) return;
  layout.position ??= position.status === 'fulfilled' ? position.value : 0;
  if (remote.status === 'fulfilled') {
    Object.assign(layout, remote.value, { stamp: Date.now(), error: null });
  } else {
    const error = remote.reason;
    if (['SESSION_EXPIRED', 'FORBIDDEN'].includes(error.code ?? '')) throw error;
    // Older servers still provide working equipment and paging.
    layout.error = error;
    layout.stamp = error.code === 'UPDATE_REQUIRED' ? Date.now() : 0;
  }
}
/** @brief Save the active page independently of the shared tile order. */
function rememberPage(s: State, position: number) {
  if (s.filter !== 'Все' || s.room) {
    s.filteredPosition = position;
    return;
  }
  const home = s.home.id;
  layoutFor(s, home).position = position;
  if (position <= 2047)
    Promise.resolve(s.api.setTilePosition(home, position)).catch(() => {
      if (s === state && s.home?.id === home)
        notify('Не удалось запомнить страницу на этом компьютере.', true);
    });
}
/** @brief Persist a drag or keyboard move against the current layout revision. */
async function reorder(s: State, from: number, to: number, capacity: number, keyboard: boolean) {
  const home = s.home.id;
  const layout = layoutFor(s, home);
  if (working || layout.saving || layout.error || !layout.stamp) {
    notify(
      layout.error?.message ||
        (layout.saving
          ? 'Дождитесь сохранения порядка плиток.'
          : 'Обновите пульт перед перестановкой плиток.'),
      true,
    );
    if (!working && !layout.saving) refresh(true);
    return;
  }
  const order = moveTile(layout.order, s.data!.devices, visibleDevices(s), from, to);
  if (!order) return;
  if (order.length > 2048) return notify('Для сохранения доступно до 2048 плиток.', true);
  const previous = layout.order;
  const revision = layout.revision;
  layout.request++;
  layout.saving = true;
  layout.order = order;
  rememberPage(s, Math.floor(to / capacity) * capacity);
  render();
  const moved = root.querySelector<HTMLElement>(`[data-slot="${to}"]`);
  moved?.classList.add('just-placed');
  if (keyboard) moved?.focus({ preventScroll: true });
  try {
    const saved = await s.api.saveTileLayout(home, { order, revision });
    Object.assign(layout, saved, { stamp: Date.now() });
    const status = root.querySelector<HTMLElement>('[data-layout-status]')!;
    if (state === s && home === s.home?.id && status) {
      status.classList.add('mint');
      status.innerHTML = icon('check', 16) + (s.demo ? 'Плитка перемещена' : 'Раскладка сохранена');
      setTimeout(() => {
        if (!status.isConnected) return;
        status.classList.remove('mint');
        status.textContent = 'Обновлено в ' + time(s.stamp!);
      }, 2200);
    }
  } catch (cause) {
    const error = cause as Error & { code?: string };
    layout.order = previous;
    layout.stamp = 0;
    if (state !== s) return;
    if (error.code === 'SESSION_EXPIRED') return handleFailure(error);
    notify(
      error.code === 'STALE'
        ? 'Раскладка изменилась на другом устройстве. Загружаем актуальный порядок.'
        : errorMessage(error),
      true,
    );
  } finally {
    layout.saving = false;
    if (state === s && home === s.home?.id) {
      root.querySelector<HTMLElement>('.tile-window')?.classList.remove('saving');
      if (!layout.stamp) {
        render();
        refresh(true);
      }
    }
  }
}
/** @brief Mount the current page of shared device tiles. */
function drawGrid(s: State, container: HTMLElement) {
  if (!container) return;
  const devices = visibleDevices(s);
  if (!devices.length) return;
  if (pager) return pager.update(devices);
  const layout = layoutFor(s, s.home.id);
  const position = (s.filter === 'Все' && !s.room ? layout.position : s.filteredPosition) || 0;
  container.parentElement!.classList.toggle('saving', !!layout.saving);
  pager = new TilePages(container, devices, position, {
    blocked: () => working || s !== state,
    draw: (cards) => drawCards(s, container, cards),
    hold: () => {
      clearTimeout(poll);
      layout.request++;
      generation++;
      root.querySelector<HTMLButtonElement>('[data-action=refresh]')?.classList.remove('spin');
    },
    release: () => {
      if (s === state) scheduleRefresh(s);
    },
    remember: (index) => rememberPage(s, index),
    reorder: (from: number, to: number, capacity: number, keyboard: boolean) => {
      // Recheck the visible IDs if a cloud sync completed during the gesture.
      const current = visibleDevices(s);
      if (
        current[from]?.id !== pager!.devices[from].id ||
        current[to]?.id !== pager!.devices[to].id
      ) {
        notify('Список устройств изменился. Переместите плитку ещё раз.', true);
        render();
        return;
      }
      reorder(s, from, to, capacity, keyboard);
    },
  });
}
/** @brief Refresh dashboard cards using the current snapshot. */
function drawCards(s: State, container: HTMLElement, devices: Channel[]) {
  const home = s.home.id;
  mountTiles(container, devices, {
    connected: s.data!.online,
    readOnly: s.home.role === 'viewer',
    pendingId: s.pendingId,
    toggle,
    inspect,
    async history(id, period) {
      try {
        return await s.api.history(home, id, period);
      } catch (cause) {
        const error = cause as Error & { code?: string };
        if (s === state && home === s.home?.id && error.code === 'SESSION_EXPIRED')
          handleFailure(error);
        throw error;
      }
    },
  });
}
/** @brief Update the visible section of the Home window. */
function render(automatic = false) {
  const s = state;
  if (!s) return;
  refreshSecurity(s);
  refreshDetails(s);
  if (panel && !s.problem && !s.loading && panel.key === panelIdentity(s)) {
    // Keep editors, pending confirmations and selected periods alive across account polls.
    root.querySelector<HTMLElement>('.top')!.outerHTML = heading(s);
    root.querySelector<HTMLElement>('footer')!.outerHTML = footer(s);
    return;
  }
  closePanel();
  // Keep the live players, monitor, drafts and archive position while account access refreshes.
  if (
    s.tab === 'cameras' &&
    cameras &&
    !s.problem &&
    !s.loading &&
    s.home &&
    cameras.home.id === s.home.id &&
    cameras.home.role === s.home.role &&
    cameras.home.canConfigure === s.home.canConfigure &&
    cameras.user.id === s.user.id
  ) {
    root.querySelector<HTMLElement>('.top')!.outerHTML = heading(s);
    root.querySelector<HTMLElement>('[data-home-cameras]')!.innerHTML = homePicker(s);
    root.querySelector<HTMLElement>('footer')!.outerHTML = footer(s);
    return;
  }
  closeCameras();
  const previous = root.querySelector<HTMLElement>('.devices:not(.departing)')!;
  const dashboardVisible = s.tab === 'dashboard' && !s.problem && s.data && !s.loading;
  const top = heading(s);
  const bottom = footer(s);
  const next = dashboardVisible ? { ...dashboard(s), top, bottom } : null;
  // Polls and command acknowledgements share the same live grid and open charts.
  if (automatic && previous && next && s.dashboard?.grid === next.grid) {
    if (s.dashboard.top !== top) root.querySelector<HTMLElement>('.top')!.outerHTML = top;
    if (s.dashboard.summary !== next.summary)
      root.querySelector<HTMLElement>('.overview')!.outerHTML = next.summary;
    if (s.dashboard.bottom !== bottom)
      root.querySelector<HTMLElement>('footer')!.outerHTML = bottom;
    s.dashboard = next;
    drawGrid(s, previous);
    return;
  }
  // Keep the open hub chart and its selected period across background refreshes.
  if (
    s.tab === 'dashboard' &&
    !s.problem &&
    s.data &&
    previous?.querySelector<HTMLDialogElement>('dialog[open]')! &&
    visibleDevices(s).length
  ) {
    drawGrid(s, previous);
    return;
  }
  const pos = root.querySelector<HTMLElement>('.inside')?.scrollTop || 0;
  s.dashboard = next;
  pager?.dispose();
  pager = undefined;
  unmountTiles(previous);
  const title =
    ['dashboard', 'cameras', 'objects', 'analytics'].includes(s.tab) || panelTab(s)
      ? ''
      : `<div class="row subhead"><h1>${titles[s.tab]}</h1>${s.tab === 'users' ? '<span class="dim">Только просмотр</span>' : s.home ? homePicker(s) : ''}</div>`;
  let html;
  if (s.problem)
    html =
      (s.tab === 'dashboard' && s.home ? hero(s) : '') +
      empty('Данные недоступны', s.problem, 'alert') +
      '<button class="retry" data-action="refresh">Повторить</button>';
  else if (s.tab !== 'users' && !managementTabs.has(s.tab) && !s.home)
    html = empty(
      'Нет доступных домов',
      s.user.isAdmin
        ? 'Добавьте дом в разделе «Администрирование».'
        : 'Обратитесь к администратору облака.',
      'home',
    );
  else if (s.loading && s.tab !== 'objects') html = empty('Получаем данные…');
  else if (next) html = next.summary + next.grid;
  else if (panelTab(s))
    html = `<div data-home-panel="${s.tab}">${s.home ? homePicker(s) : ''}</div>`;
  else html = pages[s.tab](s);
  const paged = Boolean(next);
  root.innerHTML = `${top}<main class="inside${paged ? ' paged' : ''}"><div class="wrap">${title}${html}</div></main>${bottom}`;
  const cameraHost = root.querySelector<HTMLElement>('[data-home-cameras]')!;
  if (cameraHost) void showCameras(s, cameraHost);
  const panelHost = root.querySelector<HTMLElement>('[data-home-panel]')!;
  if (panelHost) void showPanel(s, panelHost);
  drawGrid(s, root.querySelector<HTMLElement>('.devices')!);
  root.querySelector<HTMLElement>('.inside')!.scrollTop = pos;
}
/** @brief Select the requested thermostat or the first available zone. */
function zone(s: State) {
  const zones = s.data?.devices.filter((d) => d.controller === 'thermostats') || [];
  return zones.find((d) => d.id === s.selected) || zones[0];
}
/** @brief Discard cached readings and errors for the previous thermostat or time range. */
function clearHistory(s: State) {
  s.history = null;
  s.historyStamp = undefined;
  s.historyProblem = '';
}
/** @brief Handle an API failure in the current session. */
function handleFailure(error: Notice) {
  closeTemperature();
  if (error.code === 'SESSION_EXPIRED') {
    signIn();
    notify('Сессия истекла. Войдите снова.', true);
    return;
  }
  if (!state) return;
  state.problem = errorMessage(error);
  state.data = null;
  state.users = null;
  state.events = null;
  clearHistory(state);
  if (dialog.open) dialog.close();
}
/** @brief Fetch the latest data for the active home. */
async function refresh(force = false, requestedHome?: string, automatic = false) {
  const s = state;
  if (
    !s ||
    working ||
    pager?.gesture?.mode ||
    (dialog.open && dialog.querySelector<HTMLElement>('.illustration-grid')!)
  )
    return;
  clearTimeout(poll);
  const started = performance.now();
  const gen = ++generation;
  const current = () => s === state && gen === generation;
  root
    .querySelector<HTMLButtonElement>('[data-action=refresh]')
    ?.classList.toggle('spin', !automatic);
  try {
    if (
      !s.demo &&
      (!dialog.open || details || dialog.querySelector<HTMLElement>('[data-sensor-cameras]')!) &&
      (force || Date.now() - s.homesStamp >= 60000)
    ) {
      const { user, homes } = await s.api.refreshAccount();
      if (!current()) return;
      const adminChanged = s.user.isAdmin !== user.isAdmin;
      const notificationsChanged = s.user.notificationsEnabled !== user.notificationsEnabled;
      if (notificationsChanged) {
        s.unread = 0;
      }
      s.user = user;
      loadAvatar(s);
      if (!user.isAdmin) {
        s.users = null;
        if (s.tab === 'users') s.tab = 'dashboard';
      }
      s.homes = homes;
      for (const id of s.layouts.keys()) if (!homes.some((h) => h.id === id)) s.layouts.delete(id);
      s.homesStamp = Date.now();
      const previous = s.home;
      s.home = homes.find((h) => h.id === (requestedHome || previous?.id)) || homes[0];
      if (!tabAllowed(s, s.tab)) s.tab = 'dashboard';
      if (
        adminChanged ||
        notificationsChanged ||
        s.home?.id !== previous?.id ||
        s.home?.role !== previous?.role ||
        s.home?.canConfigure !== previous?.canConfigure ||
        s.home?.securityControl !== previous?.securityControl
      ) {
        s.data = s.events = s.selected = null;
        clearHistory(s);
        s.report = s.objects = undefined;
        s.panelOnline = undefined;
        s.problem = '';
        s.loading = true;
        s.filteredPosition = 0;
        s.filter = 'Все';
        s.room = '';
        closeTemperature();
        if (dialog.open) dialog.close();
        render();
      }
    }
    const home = s.home?.id;
    if (s.tab === 'objects') {
      const entries = await loadOverview(s, current, render);
      if (!current()) return;
      s.objects = entries;
    } else if (panelTab(s)) {
      if (force) closePanel();
    } else if (s.tab === 'users' && s.user.isAdmin) {
      const users = await s.api.users();
      if (!current()) return;
      s.users = users;
    } else if (s.tab === 'cameras') {
      // Cameras use their own status poll, independent of PLC availability.
      if (force)
        root
          .querySelector<HTMLElement>('[data-home-cameras]')!
          ?.shadowRoot?.querySelector<HTMLElement>('[data-camera-refresh-all]')!
          ?.click();
    } else if (home) {
      const [data] = await Promise.all([
        s.api.snapshot(home),
        s.tab !== 'analytics' && loadLayout(s, home, force),
      ]);
      if (!current()) return;
      s.data = data;
      reconcileFilters(s);
      s.objects?.set(home, data);
      if (s.tab === 'analytics') {
        await loadReport(s, current, force);
        if (!current()) return;
      }
      if (s.tab === 'events') {
        const records = await s.api.events(home);
        if (!current()) return;
        s.events = records;
      }
      if (s.tab === 'thermo') {
        const selected = zone(s)?.id ?? null;
        if (s.selected !== selected) {
          s.selected = selected;
          clearHistory(s);
          // The adjust buttons already target the replacement zone. Show it before awaiting history.
          if (selected) render();
        }
        if (selected && (!s.history || force || Date.now() - (s.historyStamp ?? 0) > 60000)) {
          let points;
          try {
            points = await s.api.history(home, selected, s.hours);
            if (!current()) return;
            s.historyProblem = '';
          } catch (cause) {
            const error = cause as Error & { code?: string };
            if (!current()) return;
            if (['SESSION_EXPIRED', 'FORBIDDEN'].includes(error.code ?? '')) throw error;
            // A missing archive must not hide current measurements or the setpoint.
            s.historyProblem = errorMessage(error);
          }
          if (!current()) return;
          s.history = points || [];
          s.historyStamp = Date.now();
        }
      }
    }
    s.problem = '';
    s.stamp = Date.now();
  } catch (cause) {
    const error = cause as Error & { code?: string };
    if (!current()) return;
    handleFailure(error);
  } finally {
    if (current()) {
      s.loading = false;
      render(automatic);
      scheduleRefresh(s, performance.now() - started);
    }
  }
}
/** @brief Schedule the next dashboard refresh. */
function scheduleRefresh(s: State, elapsed = 0) {
  clearTimeout(poll);
  if (s.demo || document.hidden) return;
  // Poll the visible dashboard only. Never overlap requests on a slow link.
  const delay =
    s.tab === 'dashboard' && s.home && !s.problem ? Math.max(250, 2000 - elapsed) : 15000;
  poll = setTimeout(() => {
    if (s === state && !document.hidden) refresh(false, undefined, true);
  }, delay);
}
/** @brief Switch dashboard section and update its data. */
function navigate(tab: string, home = state!.home, afterHomeSelection?: string) {
  if (!state || !tabAllowed({ ...state, home }, tab)) return;
  closeTemperature();
  const s = state;
  if (tab === 'objects' || s.tab === 'objects') s.data = null;
  if (tab !== s.tab || home !== s.home) s.report = undefined;
  if (tab !== s.tab || home !== s.home) s.cameraOnline = undefined;
  // The cameras tab does not poll PLCs. Fetch fresh readings before re-enabling dashboard controls.
  if (tab === 'cameras' || panelTab({ ...s, tab })) s.data = null;
  s.panelOnline = undefined;
  if (home !== s.home) {
    s.data = null;
    s.filteredPosition = 0;
    s.home = home;
    s.stamp = null;
    s.filter = 'Все';
    s.room = '';
    s.selected = null;
  }
  s.tab = tab;
  s.afterHomeSelection = afterHomeSelection;
  s.problem = '';
  clearHistory(s);
  s.users = null;
  s.events = null;
  s.loading =
    !panelTab(s) && tab !== 'cameras' && !!(tab === 'users' || tab === 'events' || !s.data);
  root.querySelector<HTMLElement>('.inside')!.scrollTop = 0;
  render();
  refresh();
}
/** @brief Apply the selected profile image to the user interface. */
function setAvatar(s: State, value: string | null) {
  if (state !== s) return;
  s.avatar = value;
  const badge = root.querySelector<HTMLButtonElement>('[data-action=profile] .avatar')!;
  if (badge) badge.outerHTML = avatar(s.user, 0, value);
}

// Keep photos out of the dashboard polling loop. A failed image must never block login.
/** @brief Read the account image for the current profile. */
function loadAvatar(s: State) {
  const version = s.user.avatarVersion;
  if (s.demo) {
    setAvatar(s, s.user.avatar ?? null);
    return;
  }
  if (s.avatarVersion === version && !s.avatarFailed) return s.avatarLoad;
  s.avatarVersion = version;
  s.avatarFailed = false;
  if (!version) {
    s.avatarLoad = undefined;
    setAvatar(s, null);
    return;
  }
  const request = s.api
    .portal(crypto.randomUUID(), undefined, 'cloud', '/auth/avatar', 'GET')
    .then(readAvatar)
    .then((value: string | null) => {
      if (s.avatarLoad === request) setAvatar(s, value);
    })
    .catch(() => {
      if (s.avatarLoad === request) s.avatarFailed = true;
    });
  s.avatarLoad = request;
  return request;
}

/** @brief Persist a replacement or remove the current image. */
async function saveAvatar(s: State, value: string | null) {
  if (s !== state) throw new Error('Войдите в учётную запись.');
  if (s.demo) {
    s.user.avatar = value;
  } else {
    try {
      const result = await s.api.portal(
        crypto.randomUUID(),
        undefined,
        'cloud',
        '/auth/avatar',
        'POST',
        { avatar: value },
      );
      if (readAvatar(result) !== value) throw new Error('Облако не подтвердило изменение фото.');
    } catch (cause) {
      const reason = cause as Notice;
      if (state === s && reason?.code === 'SESSION_EXPIRED') handleFailure(reason);
      throw new Error(
        reason?.status === 404
          ? 'Для сохранения фото обновите облако FCPLCn.'
          : errorMessage(reason),
      );
    }
    s.homesStamp = 0;
  }
  s.avatarLoad = undefined;
  setAvatar(s, value);
}

/** @brief Open the signed-in user profile. */
async function showProfile() {
  const s = state;
  if (!s) return;
  modal(
    'Профиль',
    `<div class="profile-body"><strong>${esc(s.user.name)}</strong><small>${esc(s.user.username)} · ${esc(roleName(s.user, s.home))}</small><div data-profile-avatar>Загрузка фото…</div></div>
 ${s.demo ? '<small>Фото в деморежиме хранится до закрытия приложения.</small>' : ''}
 <div class="row detail"><span>Подключение</span><strong>${s.demo ? 'Деморежим' : esc(s.host)}</strong></div>
 <div class="row detail"><span>Доступных домов</span><strong>${s.homes.length}</strong></div>
 ${
   s.demo
     ? ''
     : `<div class="row detail"><span>Приложение</span>${updateButton()}</div>
 <button class="option" data-tab="profile">${icon('lock')}<span><strong>Безопасность</strong><small>Логин, пароль и двухфакторная защита</small></span>${icon('right', 16)}</button>` +
       `<button class="option" data-action="settings">${icon('settings')}<span><strong>Настройки приложения</strong><small>Фоновая работа, уведомления и звук</small></span>${icon('right', 16)}</button>
      <button class="option" data-action="local-hub">${icon('wifi')} Локальный хаб</button>
      <button class="option" data-action="invite">${icon('plus')} Принять приглашение</button>`
 }
 <div class="actions">${s.demo ? '<button data-action="demo">Сменить роль</button>' : ''}<button data-action="logout">${icon('logout')} Выйти</button></div>`,
  );
  const container = dialog.querySelector<HTMLElement>('[data-profile-avatar]')!;
  await loadAvatar(s);
  if (s !== state || !dialog.open || !container.isConnected) return;
  if (s.avatarFailed) {
    container.innerHTML = '<button data-action="profile">Загрузить фото повторно</button>';
    return;
  }
  container.replaceChildren();
  const unmount = mountAvatarEditor(
    container,
    s.user.name,
    s.avatar ?? null,
    (value: string | null) => saveAvatar(s, value),
  );
  dialog.addEventListener('close', unmount, { once: true });
}
/** @brief Start a local session with simulated homes. */
function demo() {
  const notes = [
    'Все вкладки и список пользователей',
    'Управление устройствами и сценариями',
    'Просмотр без управления',
  ];
  modal(
    'Деморежим',
    `<p>Выберите роль для знакомства с приложением. Команды останутся в деморежиме.</p>
 ${Object.entries(preview!.roles)
   .map(
     ([role, label], i) =>
       `<button class="option" data-demo="${role}">${icon(['shield', 'user', 'eye'][i], 24)}<span><strong>${label}</strong><small>${notes[i]}</small></span>${icon('right', 16)}</button>`,
   )
   .join('')}`,
  );
}
/** @brief Open the home illustration picker. */
function chooseIllustration(s: State) {
  if (!canEditIllustration(s)) return;
  clearTimeout(poll);
  generation++;
  root.querySelector<HTMLButtonElement>('[data-action=refresh]')?.classList.remove('spin');
  modal('Рисунок объекта «' + s.home.name + '»', illustrationGallery(s));
  const save = dialog.querySelector<HTMLButtonElement>('[data-action=save-illustration]')!;
  const feedback = dialog.querySelector<HTMLElement>('[role=alert]')!;
  const grid = dialog.querySelector<HTMLElement>('.illustration-grid')!;
  grid.onchange = () => {
    save.disabled =
      grid.querySelector<HTMLInputElement>('input:checked')!.value === s.home.illustration;
    feedback.hidden = true;
  };
  dialog.addEventListener(
    'close',
    () => {
      if (s !== state) return;
      if (!s.demo && !feedback.hidden) refresh(true);
      else scheduleRefresh(s);
    },
    { once: true },
  );
}
dialog.addEventListener('cancel', (event) => {
  if (working) event.preventDefault();
});
/** @brief Persist the selected artwork for this home. */
async function saveIllustration(s: State, button: HTMLElement) {
  const choice = dialog.querySelector<HTMLInputElement>('input[name=illustration]:checked')?.value;
  if (!canEditIllustration(s) || !choice || choice === s.home.illustration) return;
  const feedback = dialog.querySelector<HTMLElement>('[role=alert]')!;
  feedback.hidden = true;
  working = true;
  dialog.inert = true;
  button.textContent = 'Сохраняем…';
  try {
    const updated = await s.api.setIllustration(s.home.id, choice);
    if (s !== state) return;
    s.homes = s.homes.map((home: Home) => (home.id === updated.id ? updated : home));
    s.home = updated;
    dialog.close();
    render();
    notify(s.demo ? 'Рисунок изменён в деморежиме' : 'Рисунок сохранён в облаке');
  } catch (cause) {
    const error = cause as Error & { code?: string };
    if (error.code === 'SESSION_EXPIRED') handleFailure(error);
    else {
      feedback.textContent = errorMessage(error);
      feedback.hidden = false;
    }
  } finally {
    working = false;
    dialog.inert = false;
    button.textContent = 'Сохранить';
  }
}
const buttonRow = (title: string) =>
  `<div class="actions"><button data-action="close">Отмена</button><button class="primary" data-action="confirm">${title}</button></div>`;
/** @brief Run a dashboard action and refresh affected state. */
async function execute(action: WireObject, message: string) {
  const s = state;
  if (!s?.data?.online || s.home.role === 'viewer' || working) return;
  const home = s.home.id;
  const current = () => s === state && s.home?.id === home;
  if (s.pendingScene && action.open !== false) return notify('Дождитесь завершения сценария.');
  if (action.sceneId) {
    // Keep navigation and the emergency close button usable during the countdown.
    s.pendingScene = true;
    notify('Выполняется сценарий…');
  } else {
    working = true;
    generation++;
    clearTimeout(poll);
    root.inert = true;
    root.classList.add('waiting');
    s.pendingId = action.id;
    if (s.pendingId) drawGrid(s, root.querySelector<HTMLElement>('.devices')!);
  }
  try {
    const result = await s.api.command(home, action);
    if (!current()) return;
    if (result?.status === 'applied') notify(message);
    else notify('Проверьте результат команды в событиях.');
  } catch (cause) {
    const error = cause as Error & { code?: string };
    if (s !== state) return;
    if (error.code === 'SESSION_EXPIRED') handleFailure(error);
    else if (current()) notify(errorMessage(error), true);
  } finally {
    if (action.sceneId) s.pendingScene = false;
    else {
      working = false;
      root.inert = false;
      root.classList.remove('waiting');
      s.pendingId = undefined;
    }
    // A quick scene can finish after navigation. A forced refresh would unmount
    // the new panel and abort its requests, including an emergency valve close.
    if (current() && (!action.sceneId || s.tab === 'dashboard')) {
      clearHistory(s);
      await refresh(true, undefined, s.tab === 'dashboard');
    }
  }
}
/** @brief Start the selected quick scenario. */
function scene(i: number, commandBase?: string) {
  if (!state?.data) return;
  const item = state.data.scenes[i];
  if (!item?.writable || state.home.role === 'viewer' || !state.data.online) return;
  if (!state.demo && item.commandBase !== commandBase)
    return notify('Сценарий изменился. Проверьте его перед запуском.', true);
  return execute({ sceneId: item.id, commandBase }, 'Сценарий выполнен');
}
/** @brief Request a change in the selected device state. */
function toggle(item: Channel) {
  if (!state?.data) return;
  if (!item.writable || !item.online || typeof item.value !== 'boolean' || !state.data.online)
    return;
  const action = { id: item.id, value: !item.value, commandBase: item.commandBase };
  const send = () => {
    const current = state?.data?.devices.find((device: Channel) => device.id === item.id);
    if (!current?.writable || !current.online || current.value !== item.value)
      return notify('Состояние изменилось. Проверьте устройство перед повторной командой.', true);
    return execute(action, 'Состояние изменено');
  };
  if (state.demo || item.controller !== 'security') return send();
  const caption = item.value ? 'Снять с охраны' : 'Поставить под охрану';
  modal(
    caption + ' «' + (item.deviceName || item.deviceId) + '»?',
    `<p>${esc(state.home.name)} · ${esc(item.room)}</p>${buttonRow(caption)}`,
    send,
  );
}
/** @brief Change the requested thermostat setpoint. */
function adjust(item: Channel, by: number, displayedBase?: string) {
  if (
    !item?.online ||
    !item.setpointWritable ||
    !Number.isFinite(item.setpointC) ||
    !state ||
    state.home.role === 'viewer'
  )
    return;
  // While history loads, the same zone ID can already refer to a different relay or boot.
  if (!state.demo && (!item.commandBase || item.commandBase !== displayedBase)) {
    render();
    return notify('Настройки термостата изменились. Проверьте зону и повторите действие.', true);
  }
  // The first step from a legacy fraction goes to the adjacent integer in that direction.
  const step = (value: number, direction: number) =>
    direction > 0 ? Math.min(125, Math.floor(value) + 1) : Math.max(-55, Math.ceil(value) - 1);
  let n = step(item.setpointC!, by);
  const { id, commandBase } = item;
  modal(
    'Заданная температура',
    `<p>${esc(item.name)} · ${esc(item.room)}</p>
 <div class="stepper"><button data-step="-1" aria-label="Уменьшить">${icon('minus')}</button><strong>${n} °C</strong><button data-step="1" aria-label="Увеличить">${icon('plus')}</button></div>${buttonRow('Применить')}`,
    () => execute({ id, setpointC: n, commandBase }, 'Температура изменена'),
  );
  for (const b of dialog.querySelectorAll<HTMLElement>('[data-step]'))
    b.onclick = () => {
      n = step(n, Number(b.dataset.step));
      dialog.querySelector<HTMLElement>('.stepper strong')!.textContent = n + ' °C';
    };
}
/** @brief Show the supported valve controls. */
function valveActions(item: Channel) {
  if (!state || state.home.role === 'viewer' || state.demo) return '';
  const canConfigure = state.user.isAdmin && state.home.canConfigure;
  const warning =
    canConfigure && !item.canOpen && item.valveOpen !== true
      ? '<small class="valve-note">Чтобы открыть воду, нужны связь с ПЛК и подтверждение, что все датчики сухие.</small>'
      : '';
  return `${warning}<div class="actions">
    <button data-valve="close" ${item.canClose ? '' : 'disabled'}>Перекрыть воду</button>
    ${canConfigure ? `<button class="primary" data-valve="open" ${item.canOpen ? '' : 'disabled'}>Открыть воду</button>` : ''}
  </div>`;
}
/** @brief Keep channel readings live without replacing confirmations or draft setpoints. */
function refreshDetails(s: State) {
  if (!dialog.open || !details) return;
  const { home, id } = details;
  const item = s.home?.id === home && s.data?.devices.find((channel) => channel.id === id);
  if (!item || s.problem || s.tab !== 'dashboard') {
    dialog.close();
    return;
  }
  inspect(item);
}
/** @brief Open details for the selected channel. */
function inspect(item: Channel) {
  if (!state) return;
  if (item.controller === 'security')
    return openSecurity(state, modal, toggle, handleFailure, item.deviceId);
  const rows: string[] = [];
  const add = (name: string, value: unknown, key?: string) =>
    rows.push(
      `<div class="row detail"><span>${name}</span><strong${key ? ` data-reading="${key}"` : ''}>${esc(value)}</strong></div>`,
    );
  if (item.room) add('Комната', item.room);
  if (item.deviceName) add('Контроллер', item.deviceName);
  if (stateLabel(item)) add('Состояние', stateLabel(item));
  const fields = [
    ['temperatureC', 'Температура', '°C'],
    ['setpointC', 'Задано', '°C'],
    ['humidityPct', 'Влажность', '%'],
    ['levelPct', 'Наполнение', '%'],
    ['supplyTemperatureC', 'Подача', '°C'],
    ['returnTemperatureC', 'Обратка', '°C'],
  ] as const;
  if (item.online)
    for (const [key, name, unit] of fields)
      if (Number.isFinite(item[key])) {
        const value = key === 'setpointC' ? fmtSetpoint(item[key]) : fmt(item[key]);
        add(name, value + ' ' + unit, key);
      }
  if (item.online && item.controller === 'leaks' && typeof item.valveOpen === 'boolean')
    add('Кран', item.valveOpen ? 'Открыт' : 'Закрыт');
  const thermostat = item.controller === 'thermostats';
  const canSwitch =
    item.writable && item.online && state.home.role !== 'viewer' && typeof item.value === 'boolean';
  const button = thermostat
    ? 'Открыть климат'
    : canSwitch
      ? item.value
        ? 'Выключить'
        : 'Включить'
      : '';
  const artwork = thermostat ? thermostatDisplay(item).svg : icon(symbol(item), 42);
  const home = state.home.id;
  const body = `<div class="big-symbol ${tone(item)}">${artwork}</div>${rows.join('')}${item.controller === 'leaks' ? valveActions(item) : ''}${button ? `<div class="actions"><button data-action="confirm" class="primary">${button}</button></div>` : ''}`;
  const { id, name: title, commandBase, closeBase } = item;
  const updating = dialog.open && details?.id === id && details.home === home;
  if (
    updating &&
    details?.title === title &&
    details.body === body &&
    details.commandBase === commandBase &&
    details.closeBase === closeBase
  )
    return;
  const focus =
    updating && document.activeElement instanceof HTMLButtonElement
      ? document.activeElement
      : undefined;
  modal(title, body, () => {
    if (thermostat) {
      if (!state) return;
      state.selected = item.id;
      navigate('thermo');
    } else if (canSwitch) toggle(item);
  });
  details = { home, id, title, body, commandBase, closeBase };
  if (focus) {
    const buttons = [...dialog.querySelectorAll('button')];
    const same = buttons.find(
      (button) =>
        !button.disabled &&
        button.dataset.action === focus.dataset.action &&
        button.dataset.valve === focus.dataset.valve &&
        button.textContent === focus.textContent,
    );
    (same ?? buttons[0])?.focus({ preventScroll: true });
  }
  dialog.querySelectorAll<HTMLElement>('[data-valve]').forEach((button) => {
    button.onclick = () => {
      const open = button.dataset.valve === 'open';
      const send = () => {
        if (state?.home?.id === home)
          void execute(
            { id, open, commandBase: open ? commandBase : closeBase },
            open ? 'Вода открыта' : 'Вода перекрыта',
          );
      };
      if (open)
        modal(
          'Открыть воду?',
          `<p>${esc(item.name)} · ${esc(item.deviceName)}</p><p>Убедитесь, что причина протечки устранена.</p>${buttonRow('Открыть воду')}`,
          send,
        );
      else {
        dialog.close();
        send();
      }
    };
  });
}
document.addEventListener('click', async (event) => {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('button')!;
  if (!button || button.disabled || working) return;
  const data = button.dataset,
    s = state;
  if (['settings', 'local-hub', 'invite', 'setup'].includes(data.action!)) {
    if (dialog.open) dialog.close();
    if (data.action === 'local-hub') return showLocalHub();
    if (data.action === 'settings') return preferences(notify, s && !s.demo);
    return enroll(
      data.action!,
      s?.origin || document.querySelector<HTMLInputElement>('#login [name=origin]')?.value || '',
      !!s,
      (result: Account) => {
        if (!s) {
          showSession(result);
          if (result.warning) notify(result.warning, true);
          return;
        }
        if (state === s) {
          s.homes = result.homes;
          navigate(
            'dashboard',
            s.homes.find((h) => h.id === result.homeId),
          );
          notify('Приглашение принято');
        }
      },
    );
  }
  if (data.action === 'close') {
    dialog.close();
    return;
  }
  if (preview && data.action === 'demo') {
    demo();
    return;
  }
  if (data.action === 'eye') {
    const field = document.querySelector<HTMLInputElement>('[name=password]')!;
    field.type = field.type === 'password' ? 'text' : 'password';
    button.innerHTML = icon(field.type === 'password' ? 'eye' : 'hide');
    button.setAttribute(
      'aria-label',
      field.type === 'password' ? 'Показать пароль' : 'Скрыть пароль',
    );
    return;
  }
  if (preview && data.demo && Object.hasOwn(preview.roles, data.demo)) {
    dialog.close();
    const demo = preview.demoSession(data.demo);
    showSession({ ...demo, api: demo.api as unknown as State['api'] });
    return;
  }
  if (!s) return;
  if (data.object !== undefined) {
    const home = s.homes.find((h) => h.id === data.object);
    if (!home) return refresh(true);
    const tab = s.afterHomeSelection;
    return navigate(tab && tabAllowed({ ...s, home }, tab) ? tab : 'dashboard', home);
  }
  if (data.action === 'temperature' || data.action === 'temperature-chart')
    return openTemperature(s, data, { refresh, handleFailure, notify });
  if (data.action === 'export') return exportReport(s, notify);
  if (s.tab === 'analytics' && (data.category || data.period || data.source)) {
    if (changeReport(s, data, notify)) {
      render();
      return refresh();
    }
    return;
  }
  if (data.action === 'confirm') {
    dialog.close();
    confirmAction?.();
    return;
  }
  if (data.action === 'profile') return showProfile();
  if (data.action === 'security') return openSecurity(s, modal, toggle, handleFailure);
  if (data.action === 'homes') {
    const keepTab = s.tab === 'cameras' || s.tab === 'analytics' || panelTab(s);
    return navigate('objects', s.home, keepTab ? s.tab : undefined);
  }
  if (data.action === 'illustration') return chooseIllustration(s);
  if (data.action === 'save-illustration') return saveIllustration(s, button);
  if (data.action === 'logout') {
    dialog.close();
    closePanel();
    closeCameras();
    working = true;
    generation++;
    clearTimeout(poll);
    try {
      if (!s.demo) await cloud.logout();
    } catch (cause) {
      const error = cause as Error & { code?: string };
      signIn();
      notify(errorMessage(error), true);
      return;
    }
    signIn();
    return;
  }
  if (data.action === 'refresh') return refresh(true);
  if (data.tab) {
    if (dialog.open) dialog.close();
    return navigate(data.tab);
  }
  if (data.filter) {
    s.filter = data.filter;
    s.filteredPosition = 0;
    render();
    return;
  }
  if (data.zone !== undefined) {
    s.selected = data.zone;
    clearHistory(s);
    render();
    return refresh();
  }
  if (data.hours) {
    s.hours = Number(data.hours);
    clearHistory(s);
    render();
    return refresh();
  }
  if (data.adjust !== undefined) return adjust(zone(s), Number(data.adjust), data.commandBase);
  if (data.scene !== undefined) return scene(Number(data.scene), data.commandBase);
});
root.addEventListener('change', (e) => {
  if (state && e.target instanceof HTMLSelectElement && e.target.id === 'room') {
    state.room = e.target.value;
    state.filteredPosition = 0;
    render();
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state && !state.demo) refresh();
});
// Pick up a rearrangement made in the browser when the user returns to the dashboard.
window.addEventListener('focus', () => {
  if (state && !state.demo && pager && !document.hidden && !dialog.open) refresh(true);
});
cloud.onShell((event) => {
  if (event.type === 'settings') {
    if (!dialog.open) void preferences(notify, state && !state.demo);
    return;
  }
  if (!state || state.demo) return;
  if (event.type === 'expired') return handleFailure({ code: 'SESSION_EXPIRED' });
  if (event.type === 'inbox' && !dialog.open) navigate('notifications');
  if (event.type === 'unread') setUnread(state, event.count);
  if (event.type === 'event') {
    playTone(event.sound);
    window.dispatchEvent(new Event('home-notifications'));
  }
});
/** @brief Restore the saved cloud session at startup or show the sign-in form. */
async function start() {
  if (preview) return signIn();
  working = true;
  root.innerHTML = '<main class="auth" role="status">Проверяем сеанс…</main>';
  try {
    const restored = await cloud.restoreSession();
    working = false;
    if (restored) showSession(restored);
    else signIn();
  } catch (cause) {
    const error = cause as Error & { code?: string };
    signIn();
    notify(errorMessage(error), true);
  } finally {
    working = false;
  }
}
void start();
/** @brief Connect the update dialog to native download and install events. */
initUpdates(
  () =>
    !!(
      working ||
      state?.pendingScene ||
      document.querySelector<HTMLElement>('[data-temperature-panel]')! ||
      root
        .querySelector<HTMLElement>('[data-home-cameras], [data-home-panel]')!
        ?.shadowRoot?.querySelector<HTMLDialogElement>('dialog[open]')! ||
      pager?.gesture?.mode ||
      [...(state?.layouts.values() || [])].some((layout) => layout.saving)
    ),
);
