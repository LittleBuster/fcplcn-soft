import { icon } from './icons.js';
import { initUpdates } from './updates.js';
import { climate } from './climate.js';
import { mountTiles, unmountTiles, TilePages, moveTile } from './generated/tiles.js';
import {
  login,
  updateButton,
  heading,
  footer,
  dashboard,
  visibleDevices,
  homePicker,
  hero,
  illustrationPath,
  canEditIllustration,
  illustrationGallery,
  people,
  sceneList,
  events,
  empty,
  esc,
  fmt,
  roleName,
  symbol,
  tone,
  stateLabel,
  time,
} from './views.js';

const cloud = window.homeCloud;
const preview = cloud.config.preview ? await import('./demo.js') : undefined;
const root = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
let state,
  pager,
  poll,
  notice,
  lastOrigin = '',
  confirmAction,
  generation = 0,
  working = false;
const pages = {
  dashboard,
  thermo: climate,
  users: people,
  scenes: sceneList,
  events,
  cameras: (s) => `<div data-home-cameras>${homePicker(s)}</div>`,
};
let cameras;

function closeCameras() {
  cameras?.unmount?.();
  cameras = undefined;
}

async function showCameras(s, container, security) {
  const page = { home: s.home, user: s.user };
  if (security) dialog.addEventListener('close', () => page.unmount?.(), { once: true });
  else cameras = page;
  const current = () =>
    s === state &&
    s.home?.id === page.home.id &&
    (security ? dialog.open : cameras === page) &&
    container.isConnected;
  try {
    const { mountCameras } = await import('./generated/cameras.js');
    if (!current()) return;
    page.unmount = mountCameras(container, {
      home: page.home,
      security,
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
        root.querySelector('footer').outerHTML = footer(s);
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
const titles = { thermo: 'Климат', users: 'Доступ к домам', scenes: 'Сценарии', events: 'События' };
document.title = cloud.product.name + ' Home';

function notify(text, failed = false) {
  clearTimeout(notice);
  toast.hidden = false;
  toast.classList.toggle('failed', failed);
  toast.textContent = text;
  notice = setTimeout(() => (toast.hidden = true), 4200);
}
function modal(title, body, handler) {
  confirmAction = handler;
  dialog.innerHTML = `<div class="row modal-head"><h2 id="modal-title">${esc(title)}</h2><button class="bare" data-action="close" aria-label="Закрыть">${icon('close')}</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
}
function setSavedPassword(form, saved) {
  form.toggleAttribute('data-saved', saved);
  form.elements.password.placeholder = saved ? '••••••••  Пароль сохранён' : 'Пароль';
  form.querySelector('[data-action=eye]').hidden = saved;
}

function signIn() {
  closeCameras();
  pager?.dispose();
  pager = null;
  generation++;
  state = null;
  working = false;
  clearTimeout(poll);
  toast.hidden = true;
  if (dialog.open) dialog.close();
  unmountTiles(root.querySelector('.devices'));
  root.innerHTML = login(lastOrigin);
  const form = root.querySelector('#login');
  const forget = form.querySelector('[data-action=forget-login]');
  let edited = false;
  form.oninput = ({ target }) => {
    edited = true;
    if (['origin', 'username', 'password'].includes(target.name)) {
      setSavedPassword(form, false);
      form.elements.totp.value = '';
      form.querySelector('#otp').hidden = form.elements.totp.disabled = true;
      form.querySelector('[role=alert]').hidden = true;
    }
  };
  forget.onclick = async () => {
    if (working) return;
    form.inert = true;
    try {
      await cloud.forgetLogin();
      form.reset();
      form.elements.origin.value = lastOrigin;
      form.elements.remember.checked = false;
      setSavedPassword(form, false);
      forget.hidden = true;
      form.querySelector('[role=alert]').hidden = true;
      form.querySelector('#otp').hidden = form.elements.totp.disabled = true;
    } catch (error) {
      notify(errorMessage(error), true);
    } finally {
      form.inert = false;
      form.elements.username.focus();
    }
  };
  if (preview) return;
  cloud
    .loginHint()
    .then((hint) => {
      if (!form.isConnected || edited || working) return;
      if (hint.origin) lastOrigin = form.elements.origin.value = hint.origin;
      form.elements.remember.checked = hint.remember;
      if (hint.saved) {
        form.elements.username.value = hint.username;
        setSavedPassword(form, true);
        forget.hidden = false;
      }
    })
    .catch((error) => {
      if (form.isConnected) {
        forget.hidden = false;
        notify(errorMessage(error), true);
      }
    });
}
function showSession({ user, homes, api }) {
  clearTimeout(notice);
  toast.hidden = true;
  const demo = !!api;
  state = {
    user,
    homes,
    home: homes[0],
    homesStamp: Date.now(),
    layouts: new Map(),
    filteredPosition: 0,
    tab: 'dashboard',
    api: api || cloud,
    demo,
    host: demo ? '' : new URL(lastOrigin).host,
    filter: 'Все',
    room: '',
    hours: 24,
    history: null,
    loading: true,
  };
  render();
  refresh();
}
function errorMessage(reason) {
  return reason?.message || 'Проверьте подключение к облаку.';
}
root.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  if (working || form.id !== 'login') return;
  const feedback = form.querySelector('[role=alert]');
  feedback.hidden = true;
  const payload = Object.fromEntries(new FormData(form));
  payload.remember = form.elements.remember.checked;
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
  const submit = form.querySelector('button[type=submit]');
  submit.textContent = 'Подключаемся…';
  try {
    const result = await cloud.login(payload);
    working = false;
    form.reset();
    showSession(result);
    if (result.warning) notify(result.warning, true);
  } catch (error) {
    if (
      error.code === 'PASSWORD_REQUIRED' ||
      (error.code === 'INVALID_LOGIN' && form.elements.totp.disabled)
    ) {
      setSavedPassword(form, false);
    }
    if (error.code === 'TOTP_REQUIRED') {
      form.querySelector('#otp').hidden = false;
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

function layoutFor(s, home) {
  if (!s.layouts.has(home)) s.layouts.set(home, { order: [], revision: 0, stamp: 0, request: 0 });
  return s.layouts.get(home);
}
async function loadLayout(s, home, force) {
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
    if (['SESSION_EXPIRED', 'FORBIDDEN'].includes(error.code)) throw error;
    // Older servers still provide working equipment and paging.
    layout.error = error;
    layout.stamp = error.code === 'UPDATE_REQUIRED' ? Date.now() : 0;
  }
}
function rememberPage(s, position) {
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
async function reorder(s, from, to, capacity, keyboard) {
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
  const order = moveTile(layout.order, s.data.devices, visibleDevices(s), from, to);
  if (!order) return;
  if (order.length > 2048) return notify('Для сохранения доступно до 2048 плиток.', true);
  const previous = layout.order;
  const revision = layout.revision;
  layout.request++;
  layout.saving = true;
  layout.order = order;
  rememberPage(s, Math.floor(to / capacity) * capacity);
  render();
  const moved = root.querySelector(`[data-slot="${to}"]`);
  moved?.classList.add('just-placed');
  if (keyboard) moved?.focus({ preventScroll: true });
  try {
    const saved = await s.api.saveTileLayout(home, { order, revision });
    Object.assign(layout, saved, { stamp: Date.now() });
    const status = root.querySelector('[data-layout-status]');
    if (state === s && home === s.home?.id && status) {
      status.classList.add('mint');
      status.innerHTML = icon('check', 16) + (s.demo ? 'Плитка перемещена' : 'Раскладка сохранена');
      setTimeout(() => {
        if (!status.isConnected) return;
        status.classList.remove('mint');
        status.textContent = 'Обновлено в ' + time(s.stamp);
      }, 2200);
    }
  } catch (error) {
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
      root.querySelector('.tile-window')?.classList.remove('saving');
      if (!layout.stamp) {
        render();
        refresh(true);
      }
    }
  }
}
function drawGrid(s, container) {
  if (!container) return;
  const devices = visibleDevices(s);
  if (!devices.length) return;
  if (pager) return pager.update(devices);
  const layout = layoutFor(s, s.home.id);
  const position = (s.filter === 'Все' && !s.room ? layout.position : s.filteredPosition) || 0;
  container.parentElement.classList.toggle('saving', !!layout.saving);
  pager = new TilePages(container, devices, position, {
    blocked: () => working || s !== state,
    draw: (cards) => drawCards(s, container, cards),
    hold: () => {
      clearTimeout(poll);
      layout.request++;
      generation++;
      root.querySelector('[data-action=refresh]')?.classList.remove('spin');
    },
    release: () => {
      if (s === state) scheduleRefresh(s);
    },
    remember: (index) => rememberPage(s, index),
    reorder: (from, to, capacity, keyboard) => {
      // Recheck the visible IDs if a cloud sync completed during the gesture.
      const current = visibleDevices(s);
      if (
        current[from]?.id !== pager.devices[from].id ||
        current[to]?.id !== pager.devices[to].id
      ) {
        notify('Список устройств изменился. Переместите плитку ещё раз.', true);
        render();
        return;
      }
      reorder(s, from, to, capacity, keyboard);
    },
  });
}
function drawCards(s, container, devices) {
  const home = s.home.id;
  mountTiles(container, devices, {
    connected: s.data.online,
    readOnly: s.home.role === 'viewer',
    pendingId: s.pendingId,
    toggle,
    inspect,
    async history(id, period) {
      try {
        return await s.api.history(home, id, period);
      } catch (error) {
        if (s === state && home === s.home?.id && error.code === 'SESSION_EXPIRED')
          handleFailure(error);
        throw error;
      }
    },
  });
}
function render() {
  const s = state;
  if (!s) return;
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
    root.querySelector('.top').outerHTML = heading(s);
    root.querySelector('[data-home-cameras]').innerHTML = homePicker(s);
    root.querySelector('footer').outerHTML = footer(s);
    return;
  }
  closeCameras();
  const previous = root.querySelector('.devices:not(.departing)');
  // Keep the open hub chart and its selected period across background refreshes.
  if (
    s.tab === 'dashboard' &&
    !s.problem &&
    s.data &&
    previous?.querySelector('dialog[open]') &&
    visibleDevices(s).length
  ) {
    drawGrid(s, previous);
    return;
  }
  const pos = root.querySelector('.inside')?.scrollTop || 0;
  pager?.dispose();
  pager = null;
  unmountTiles(previous);
  const title =
    s.tab === 'dashboard' || s.tab === 'cameras'
      ? ''
      : `<div class="row subhead"><h1>${titles[s.tab]}</h1>${s.tab === 'users' ? '<span class="dim">Только просмотр</span>' : s.home ? homePicker(s) : ''}</div>`;
  let html;
  if (s.problem)
    html =
      (s.tab === 'dashboard' && s.home ? hero(s) : '') +
      empty('Данные недоступны', s.problem, 'alert') +
      '<button class="retry" data-action="refresh">Повторить</button>';
  else if (s.tab !== 'users' && !s.home)
    html = empty('Нет доступных домов', 'Обратитесь к администратору облака.', 'home');
  else if (s.loading) html = empty('Получаем данные…');
  else html = pages[s.tab](s);
  const paged = s.tab === 'dashboard' && !s.problem && s.data && !s.loading;
  root.innerHTML = `${heading(s)}<main class="inside${paged ? ' paged' : ''}"><div class="wrap">${title}${html}</div></main>${footer(s)}`;
  const cameraHost = root.querySelector('[data-home-cameras]');
  if (cameraHost) void showCameras(s, cameraHost);
  drawGrid(s, root.querySelector('.devices'));
  root.querySelector('.inside').scrollTop = pos;
}
function zone(s) {
  const zones = s.data?.devices.filter((d) => d.controller === 'thermostats') || [];
  return zones.find((d) => d.id === s.selected) || zones[0];
}
function handleFailure(error) {
  if (error.code === 'SESSION_EXPIRED') {
    signIn();
    notify('Сессия истекла. Войдите снова.', true);
    return;
  }
  state.problem = errorMessage(error);
  state.data = null;
  state.users = null;
  state.events = null;
  state.history = null;
  if (dialog.open) dialog.close();
}
async function refresh(force = false) {
  const s = state;
  if (
    !s ||
    working ||
    pager?.gesture?.mode ||
    (dialog.open && dialog.querySelector('.illustration-grid'))
  )
    return;
  clearTimeout(poll);
  const gen = ++generation;
  const current = () => s === state && gen === generation;
  root.querySelector('[data-action=refresh]')?.classList.add('spin');
  try {
    if (!s.demo && !dialog.open && (force || Date.now() - s.homesStamp >= 60000)) {
      const { user, homes } = await s.api.refreshAccount();
      if (!current()) return;
      const adminChanged = s.user.isAdmin !== user.isAdmin;
      s.user = user;
      if (!user.isAdmin) {
        s.users = null;
        if (s.tab === 'users') s.tab = 'dashboard';
      }
      s.homes = homes;
      for (const id of s.layouts.keys()) if (!homes.some((h) => h.id === id)) s.layouts.delete(id);
      s.homesStamp = Date.now();
      const previous = s.home;
      s.home = homes.find((h) => h.id === previous?.id) || homes[0];
      if (
        adminChanged ||
        s.home?.id !== previous?.id ||
        s.home?.role !== previous?.role ||
        s.home?.canConfigure !== previous?.canConfigure ||
        s.home?.securityControl !== previous?.securityControl
      ) {
        s.data = s.history = s.events = s.selected = null;
        s.problem = '';
        s.loading = true;
        s.filteredPosition = 0;
        s.filter = 'Все';
        s.room = '';
        if (dialog.open) dialog.close();
        render();
      }
    }
    const home = s.home?.id;
    if (s.tab === 'users' && s.user.isAdmin) {
      const users = await s.api.users();
      if (!current()) return;
      s.users = users;
    } else if (s.tab === 'cameras') {
      // Cameras use their own status poll, independent of PLC availability.
      if (force)
        root
          .querySelector('[data-home-cameras]')
          ?.shadowRoot?.querySelector('[data-camera-refresh-all]')
          ?.click();
    } else if (home) {
      const [data] = await Promise.all([s.api.snapshot(home), loadLayout(s, home, force)]);
      if (!current()) return;
      s.data = data;
      if (s.tab === 'events') {
        const records = await s.api.events(home);
        if (!current()) return;
        s.events = records;
      }
      const selected = zone(s);
      if (s.tab === 'thermo' && selected) {
        s.selected = selected.id;
        if (!s.history || force || Date.now() - s.historyStamp > 60000) {
          let points;
          try {
            points = await s.api.history(home, s.selected, s.hours);
            if (!current()) return;
            s.historyProblem = '';
          } catch (error) {
            if (!current()) return;
            if (['SESSION_EXPIRED', 'FORBIDDEN'].includes(error.code)) throw error;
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
  } catch (error) {
    if (!current()) return;
    handleFailure(error);
  } finally {
    if (current()) {
      s.loading = false;
      render();
      scheduleRefresh(s);
    }
  }
}
function scheduleRefresh(s) {
  clearTimeout(poll);
  if (!s.demo)
    poll = setTimeout(() => {
      if (s === state && !document.hidden) refresh();
    }, 15000);
}
function navigate(tab, home = state.home) {
  if (!Object.hasOwn(pages, tab) || (tab === 'users' && !state.user.isAdmin)) return;
  const s = state;
  if (tab !== s.tab || home !== s.home) s.cameraOnline = undefined;
  // The cameras tab does not poll PLCs. Fetch fresh readings before re-enabling dashboard controls.
  if (tab === 'cameras') s.data = null;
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
  s.problem = '';
  s.history = null;
  s.users = null;
  s.events = null;
  s.loading = tab !== 'cameras' && !!(tab === 'users' || tab === 'events' || !s.data);
  root.querySelector('.inside').scrollTop = 0;
  render();
  refresh();
}
function showProfile() {
  const s = state;
  modal(
    'Профиль',
    `<div class="profile-body"><strong>${esc(s.user.name)}</strong><small>${esc(s.user.username)} · ${esc(roleName(s.user, s.home))}</small></div>
 <div class="row detail"><span>Подключение</span><strong>${s.demo ? 'Деморежим' : esc(s.host)}</strong></div>
 <div class="row detail"><span>Доступных домов</span><strong>${s.homes.length}</strong></div>
 ${s.demo ? '' : `<div class="row detail"><span>Приложение</span>${updateButton()}</div>`}
 <div class="actions">${s.demo ? '<button data-action="demo">Сменить роль</button>' : ''}<button data-action="logout">${icon('logout')} Выйти</button></div>`,
  );
}
function demo() {
  const notes = [
    'Все вкладки и список пользователей',
    'Управление устройствами и сценариями',
    'Просмотр без управления',
  ];
  modal(
    'Деморежим',
    `<p>Выберите роль для знакомства с приложением. Команды останутся в деморежиме.</p>
 ${Object.entries(preview.roles)
   .map(
     ([role, label], i) =>
       `<button class="option" data-demo="${role}">${icon(['shield', 'user', 'eye'][i], 24)}<span><strong>${label}</strong><small>${notes[i]}</small></span>${icon('right', 16)}</button>`,
   )
   .join('')}`,
  );
}
function selectHome() {
  modal(
    'Выберите дом',
    state.homes
      .map(
        (home) =>
          `<button data-home="${esc(home.id)}" class="option"><img src="${illustrationPath(home.illustration)}" width="92" height="52" alt=""><span><strong>${esc(home.name)}</strong><small>${esc(roleName(state.user, home))}</small></span>${icon(home.id === state.home.id ? 'check' : 'right', 18)}</button>`,
      )
      .join(''),
  );
}
function chooseIllustration(s) {
  if (!canEditIllustration(s)) return;
  clearTimeout(poll);
  generation++;
  root.querySelector('[data-action=refresh]')?.classList.remove('spin');
  modal('Рисунок объекта «' + s.home.name + '»', illustrationGallery(s));
  const save = dialog.querySelector('[data-action=save-illustration]');
  const feedback = dialog.querySelector('[role=alert]');
  const grid = dialog.querySelector('.illustration-grid');
  grid.onchange = () => {
    save.disabled = grid.querySelector('input:checked').value === s.home.illustration;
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
async function saveIllustration(s, button) {
  const choice = dialog.querySelector('input[name=illustration]:checked')?.value;
  if (!canEditIllustration(s) || !choice || choice === s.home.illustration) return;
  const feedback = dialog.querySelector('[role=alert]');
  feedback.hidden = true;
  working = true;
  dialog.inert = true;
  button.textContent = 'Сохраняем…';
  try {
    const updated = await s.api.setIllustration(s.home.id, choice);
    if (s !== state) return;
    s.homes = s.homes.map((home) => (home.id === updated.id ? updated : home));
    s.home = updated;
    dialog.close();
    render();
    notify(s.demo ? 'Рисунок изменён в деморежиме' : 'Рисунок сохранён в облаке');
  } catch (error) {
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
const buttonRow = (title) =>
  `<div class="actions"><button data-action="close">Отмена</button><button class="primary" data-action="confirm">${title}</button></div>`;
async function execute(action, message) {
  const s = state;
  if (!s.data?.online || s.home.role === 'viewer' || working) return;
  working = true;
  generation++;
  clearTimeout(poll);
  root.inert = true;
  root.classList.add('waiting');
  s.pendingId = action.id;
  if (s.pendingId) drawGrid(s, root.querySelector('.devices'));
  try {
    const result = await s.api.command(s.home.id, action);
    if (result?.status === 'applied') notify(message);
    else notify('Проверьте результат команды в событиях.');
  } catch (error) {
    if (error.code === 'SESSION_EXPIRED') handleFailure(error);
    else notify(errorMessage(error), true);
  } finally {
    working = false;
    root.inert = false;
    root.classList.remove('waiting');
    s.pendingId = undefined;
    if (s === state) {
      s.history = null;
      await refresh(true);
    }
  }
}
function scene(i) {
  const item = state.data.scenes[i];
  if (!item?.writable || state.home.role === 'viewer' || !state.data.online) return;
  return execute({ sceneId: item.id }, 'Сценарий выполнен');
}
function toggle(item) {
  if (!item.writable || !item.online || typeof item.value !== 'boolean' || !state.data.online)
    return;
  const action = { id: item.id, value: !item.value };
  const caption = item.value ? 'Выключить' : 'Включить';
  const send = () => execute(action, 'Состояние изменено');
  if (state.demo || item.controller === 'lights') send();
  else
    modal(
      caption + ' «' + item.name + '»?',
      `<p>${esc(state.home.name)} · ${esc(item.room)}</p>${buttonRow(caption)}`,
      send,
    );
}
function adjust(item, by = 0) {
  if (
    !item?.online ||
    !item.setpointWritable ||
    !Number.isFinite(item.setpointC) ||
    state.home.role === 'viewer'
  )
    return;
  let n = Math.min(125, Math.max(-55, item.setpointC + by));
  modal(
    'Заданная температура',
    `<p>${esc(item.name)} · ${esc(item.room)}</p>
 <div class="stepper"><button data-step="-0.5" aria-label="Уменьшить">${icon('minus')}</button><strong>${fmt(n)} °C</strong><button data-step="0.5" aria-label="Увеличить">${icon('plus')}</button></div>${buttonRow('Применить')}`,
    () => execute({ id: item.id, setpointC: n }, 'Температура изменена'),
  );
  for (const b of dialog.querySelectorAll('[data-step]'))
    b.onclick = () => {
      n = Math.min(125, Math.max(-55, n + Number(b.dataset.step)));
      dialog.querySelector('.stepper strong').textContent = fmt(n) + ' °C';
    };
}
function inspect(item) {
  const rows = [];
  const add = (name, value) =>
    rows.push(`<div class="row detail"><span>${name}</span><strong>${esc(value)}</strong></div>`);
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
  ];
  if (item.online)
    for (const [key, name, unit] of fields)
      if (Number.isFinite(item[key])) add(name, fmt(item[key]) + ' ' + unit);
  if (item.online && item.controller === 'leaks' && typeof item.valveOpen === 'boolean')
    add('Кран', item.valveOpen ? 'Открыт' : 'Закрыт');
  const thermostat = item.controller === 'thermostats';
  const canSwitch =
    item.writable && item.online && state.home.role !== 'viewer' && typeof item.value === 'boolean';
  const security = item.controller === 'security';
  if (security && item.zones?.length) rows.push('<div data-sensor-cameras></div>');
  const button = thermostat
    ? 'Открыть климат'
    : canSwitch
      ? security
        ? item.value
          ? 'Снять с охраны'
          : 'Поставить под охрану'
        : item.value
          ? 'Выключить'
          : 'Включить'
      : '';
  modal(
    item.name,
    `<div class="big-symbol ${tone(item)}">${icon(symbol(item), 42)}</div>${rows.join('')}${button ? `<div class="actions"><button data-action="confirm" class="primary">${button}</button></div>` : ''}`,
    () => {
      if (thermostat) {
        state.selected = item.id;
        navigate('thermo');
      } else if (canSwitch) toggle(item);
    },
  );
  const panel = dialog.querySelector('[data-sensor-cameras]');
  if (panel) void showCameras(state, panel, { deviceId: item.deviceId, zones: item.zones });
}
document.addEventListener('click', async (event) => {
  const button = event.target.closest('button');
  if (!button || button.disabled || working) return;
  const data = button.dataset,
    s = state;
  if (data.action === 'close') {
    dialog.close();
    return;
  }
  if (preview && data.action === 'demo') {
    demo();
    return;
  }
  if (data.action === 'eye') {
    const field = document.querySelector('[name=password]');
    field.type = field.type === 'password' ? 'text' : 'password';
    button.innerHTML = icon(field.type === 'password' ? 'eye' : 'hide');
    button.setAttribute(
      'aria-label',
      field.type === 'password' ? 'Показать пароль' : 'Скрыть пароль',
    );
    return;
  }
  if (preview && Object.hasOwn(preview.roles, data.demo)) {
    dialog.close();
    showSession(preview.demoSession(data.demo));
    return;
  }
  if (!s) return;
  if (data.action === 'confirm') {
    dialog.close();
    confirmAction?.();
    return;
  }
  if (data.action === 'profile') return showProfile();
  if (data.action === 'homes') return selectHome();
  if (data.action === 'illustration') return chooseIllustration(s);
  if (data.action === 'save-illustration') return saveIllustration(s, button);
  if (data.action === 'logout') {
    dialog.close();
    closeCameras();
    working = true;
    generation++;
    clearTimeout(poll);
    try {
      if (!s.demo) await cloud.logout();
    } catch (error) {
      signIn();
      notify(errorMessage(error), true);
      return;
    }
    signIn();
    return;
  }
  if (data.action === 'refresh') return refresh(true);
  if (data.home !== undefined) {
    dialog.close();
    const home = s.homes.find((entry) => entry.id === data.home);
    if (!home) return refresh(true);
    return navigate(s.tab === 'cameras' ? 'cameras' : 'dashboard', home);
  }
  if (data.tab) return navigate(data.tab);
  if (data.filter) {
    s.filter = data.filter;
    s.filteredPosition = 0;
    render();
    return;
  }
  if (data.zone !== undefined) {
    s.selected = data.zone;
    s.history = null;
    render();
    return refresh();
  }
  if (data.hours) {
    s.hours = Number(data.hours);
    s.history = null;
    render();
    return refresh();
  }
  if (data.adjust !== undefined) return adjust(zone(s), Number(data.adjust));
  if (data.scene !== undefined) return scene(Number(data.scene));
});
root.addEventListener('change', (e) => {
  if (e.target.id === 'room') {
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
signIn();
initUpdates(
  () =>
    working ||
    root.querySelector('[data-home-cameras]')?.shadowRoot?.querySelector('dialog[open]') ||
    pager?.gesture?.mode ||
    [...(state?.layouts.values() || [])].some((layout) => layout.saving),
);
