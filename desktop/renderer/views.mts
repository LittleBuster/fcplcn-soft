/**
 * @file views.mts
 * @brief Home templates and status formatting.
 */
import type { State, Channel, User, Home, Scene, TemperatureReading } from '../model.js';
import { icon } from './icons.mjs';
import { homeTemperature } from './temperature.mjs';
import { securitySummary } from './security.mjs';
import { orderedTiles, sceneArtwork, sceneIds, thermostatDisplay } from './tiles.js';
const { name, fullName } = window.homeCloud.product;
const { illustrations } = window.homeCloud;
const chars: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (c) => chars[c]);
export const fmt = (n: number | null | undefined, d = 1) =>
  Number.isFinite(n) ? n!.toFixed(d).replace('.', ',') : '—';
/** @brief Keep fractional settings visible until the user actually changes them. */
export const fmtSetpoint = (n: number | null | undefined) => fmt(n, Number.isInteger(n) ? 0 : 1);
const label = (v: unknown, on: string, off: string) =>
  v === true ? on : v === false ? off : 'Нет данных';
const brand = `<div class="brand"><img src="../assets/icon.svg" width="46" height="46" alt="">${esc(name)} <b>Home</b></div>`;
export const time = (at: string | number | Date) =>
  new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const tabs = {
  objects: 'Дома',
  dashboard: 'Пульт',
  thermo: 'Климат',
  scenes: 'Сценарии',
  cameras: 'Камеры',
  controllers: 'Контроллеры',
  events: 'События',
  analytics: 'Аналитика',
  admin: 'Администрирование',
  users: 'Доступ',
};
/** @brief Check access to a navigation tab for the current role. */
export function tabAllowed(s: State, id: string) {
  if (id === 'objects') return s.homes.length > 0;
  if (id === 'analytics') return !s.demo && !!s.home;
  if (id === 'admin') return !s.demo && s.user.isAdmin;
  if (id === 'controllers') return !s.demo && s.user.isAdmin && s.home?.canConfigure === true;
  if (id === 'users') return s.demo && s.user.isAdmin;
  if (id === 'notifications') return !s.demo && s.user.notificationsEnabled;
  if (id === 'profile') return !s.demo;
  return Object.hasOwn(tabs, id);
}
const family: Record<string, string> = {
  lights: 'Свет',
  sockets: 'Розетки',
  thermostats: 'Климат',
  meteo: 'Климат',
  heating: 'Климат',
  power: 'Контроль',
  leaks: 'Контроль',
  security: 'Контроль',
  irrigation: 'Вода',
  tanks: 'Вода',
};
export const roleName = (user: User, home: Home) =>
  user.isAdmin
    ? 'Администратор'
    : home?.role === 'owner'
      ? 'Владелец'
      : home?.role === 'viewer'
        ? 'Наблюдатель'
        : 'Пользователь';
/** @brief Render the application update control. */
export function updateButton() {
  return `<button type="button" class="quiet app-version" data-action="check-update" title="Проверить обновления">${icon('refresh', 15)} ${esc(name)} Home · ${esc(window.homeCloud.config.version)}</button>`;
}
/** @brief Render an account image or a fallback initial. */
export function avatar(person: User, i = 0, photo: string | null | undefined = null) {
  if (photo)
    return `<span class="avatar"><img src="data:image/jpeg;base64,${esc(photo)}" alt=""></span>`;
  const initials = (person.name || person.username)
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p.charAt(0))
    .join('');
  return `<span class="avatar tone-${i % 4}">${esc(initials.toUpperCase())}</span>`;
}
/** @brief Render an empty view with an optional explanation. */
export function empty(title: string, message = '', symbol = 'cloud') {
  return `<div class="empty">${icon(symbol, 36)}<h3>${esc(title)}</h3><span>${esc(message)}</span></div>`;
}
/** @brief Render the cloud login form. */
export function login(origin: string) {
  return `<main class="auth"><section class="signin panel">
  <div class="art"><div class="dots"></div><div>${brand}<p>${esc(fullName)}</p></div><img src="house.svg" alt="" class="house"></div>
  <form id="login">
   <h1>Вход в облако</h1>
   <label>Адрес облака<span class="field">${icon('cloud')}<input name="origin" value="${esc(origin)}" placeholder="https://cloud.example.ru" required maxlength="300" spellcheck="false" autocapitalize="off"></span></label>
   <label>Логин<span class="field">${icon('user')}<input name="username" value="admin" placeholder="Имя пользователя" required autocomplete="username" maxlength="254" spellcheck="false" autocapitalize="off"></span></label>
   <label>Пароль<span class="field">${icon('lock')}<input name="password" type="password" autocomplete="current-password" maxlength="256"><button type="button" class="bare" data-action="eye" aria-label="Показать пароль">${icon('eye')}</button></span></label>
   <label id="otp" hidden>Код подтверждения<span class="field">${icon('shield')}<input disabled name="totp" autocomplete="one-time-code" placeholder="Код из приложения" maxlength="32"></span></label>
   <div class="remember-row">
     <label><input type="checkbox" name="remember" checked>Запомнить меня</label>
     <button type="button" class="quiet" data-action="forget-login" hidden>Забыть данные</button>
   </div>
   <div class="remember-row restore-row">
     <label><input type="checkbox" name="restore" checked>Восстанавливать сеанс при запуске</label>
   </div>
   <p role="alert" hidden></p>
   <button class="primary" type="submit">Войти ${icon('arrow')}</button>
   <div class="auth-links"><button class="quiet" type="button" data-action="invite">Приглашение</button>
   <button class="quiet" type="button" data-action="setup">Настройка по коду</button></div>
   <button type="button" data-action="local-hub">${icon('wifi', 18)} Локальный хаб</button>
   ${window.homeCloud.config.preview ? '<button class="quiet" type="button" data-action="demo">Открыть деморежим</button>' : updateButton()}
  </form>
 </section></main>`;
}
/** @brief Render navigation and active account information. */
export function heading(s: State) {
  const user = s.user;
  return `<header class="top"><div class="wrap">
 ${brand}
 <nav aria-label="Разделы">${Object.entries(tabs)
   .filter(([id]) => tabAllowed(s, id))
   .map(
     ([id, t]) =>
       `<button data-tab="${id}" aria-pressed="${id === s.tab}" title="${t}" aria-label="${t}">${icon(id === 'analytics' ? 'graph' : id, 18)}<span>${t}</span></button>`,
   )
   .join('')}</nav>
 <div class="profile"><button class="bare" data-action="refresh" title="Обновить" aria-label="Обновить">${icon('refresh')}</button>
 ${tabAllowed(s, 'notifications') ? notificationButton(s) : ''}
 <button data-action="profile" class="bare" aria-label="Профиль · ${esc(user.name || user.username)}">${avatar(user, 0, s.avatar)}<span>${esc((user.name || user.username).split(' ')[0])}</span>${icon('down', 16)}</button></div>
 </div></header>`;
}
/** @brief Render the inbox button and unread count. */
export function notificationButton(s: State) {
  const count = s.unread || 0;
  const label = count ? 'Уведомления · непрочитанных ' + count : 'Уведомления';
  return `<button class="bare bell" data-tab="notifications" title="${label}" aria-label="${label}" aria-pressed="${s.tab === 'notifications'}">${icon('bell', 21)}${count ? `<b>${count > 99 ? '99+' : count}</b>` : ''}</button>`;
}
/** @brief Determine the availability indicator for the current home. */
function homeOnline(s: State) {
  return s.tab === 'cameras' ? s.cameraOnline : (s.panelOnline ?? s.data?.online);
}
/** @brief Render connectivity and last refresh information. */
export function footer(s: State) {
  const online = homeOnline(s);
  const active = online && !s.problem;
  const saving = s.layouts.get(s.home?.id)?.saving;
  return `<footer><div class="wrap"><span class="${s.problem ? 'red' : active ? 'mint' : ''}">${icon('cloud', 18)} ${s.demo ? 'Деморежим' : s.problem ? 'Связь прервана' : s.host}</span><b>·</b><span>${esc(roleName(s.user, s.home))}</span><div class="spacer"></div>
 ${s.home && (online !== undefined || s.loading || s.tab === 'cameras') ? `<span class="link-state">${icon('wifi', 16)} ${s.loading || (s.tab === 'cameras' && s.cameraOnline === undefined && !s.problem) ? 'Подключение…' : active ? 'Хаб на связи' : 'Хаб недоступен'}</span><b>·</b>` : ''}
 <span data-layout-status role="status">${saving ? 'Сохраняем раскладку…' : s.stamp ? 'Обновлено в ' + time(s.stamp) : esc(name) + ' Home'}</span></div></footer>`;
}
/** @brief Render the list of accessible homes. */
export function homePicker(s: State) {
  return `<button data-action="homes" class="bare choose-home" title="Мои дома" ${!s.homes.length ? 'disabled' : ''}><span>${esc(s.home?.name)}</span>${icon('objects', 22)}</button>`;
}
/** @brief Resolve a bundled home illustration by identifier. */
export function illustrationPath(id: string) {
  return id !== 'house' && Object.hasOwn(illustrations, id) ? `buildings/${id}.svg` : 'house.svg';
}
export const canEditIllustration = (s: State) => s.user.isAdmin && s.home?.canConfigure;
/** @brief Render artwork and the edit control for this home. */
function homeArt(s: State) {
  const image = `<img src="${illustrationPath(s.home.illustration)}" class="house" alt="${esc(illustrations[s.home.illustration] || illustrations.house)}">`;
  return canEditIllustration(s)
    ? `<button type="button" class="bare hero-art" data-action="illustration" aria-label="Изменить рисунок объекта" title="Изменить рисунок объекта">${image}<span class="art-pencil">${icon('pencil', 16)}</span></button>`
    : `<div class="hero-art">${image}</div>`;
}
/** @brief Render the available home illustrations. */
export function illustrationGallery(s: State) {
  const current = s.home.illustration;
  const choices = Object.entries(illustrations)
    .map(
      ([id, label]) => `<label class="illustration-choice">
    <input type="radio" name="illustration" value="${id}" ${current === id ? 'checked autofocus' : ''}>
    <img src="${illustrationPath(id)}" alt="">
    <span>${esc(label)}<i>${icon('check', 15)}</i></span>
  </label>`,
    )
    .join('');
  return `<div class="illustration-grid" role="radiogroup" aria-label="Рисунок объекта">${choices}</div>
    <div role="alert" hidden></div>
    <div class="actions"><span class="save-hint">${icon(s.demo ? 'play' : 'cloud', 18)}${s.demo ? 'В деморежиме рисунок сохранится до закрытия приложения.' : 'Рисунок увидят все пользователи объекта.'}</span>
    <button data-action="close">Отмена</button><button class="primary" data-action="save-illustration" disabled>Сохранить</button></div>`;
}
/** @brief Format a humidity reading with its unit. */
function humidityReading(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return '';
  const humidity = value.toLocaleString('ru-RU', { maximumFractionDigits: 1 });
  return `<span class="temperature-humidity" data-pult-temperature-humidity title="Влажность">${icon('drop', 15)}${humidity} %</span>`;
}
/** @brief Render one value in the dashboard header. */
function metric(
  symbol: string,
  title: string,
  value: unknown,
  unit: string,
  humidity?: number | null,
) {
  return `<div class="metric"><span>${icon(symbol, 16)}${esc(title)}</span><strong>${value}<small>${unit}</small></strong>${humidityReading(humidity)}</div>`;
}
/** @brief Render a selected sensor and its available measurements. */
function temperatureMetric(
  { sensor, source, deviceName, name, label: caption }: TemperatureReading,
  slot: string,
  editable: boolean,
) {
  const title = source ? esc(deviceName + ' · ' + name) : 'Датчик температуры не выбран';
  const label = esc(caption || name || (slot === 'secondary' ? 'Датчик 2' : 'Датчик 1'));
  const heading = editable
    ? `<button class="bare" data-action="temperature" data-slot="${slot}" aria-label="Настроить датчики температуры · ${label}" title="${source ? title : 'Выбрать датчик температуры'}" aria-haspopup="dialog">${icon('settings', 16)}<span>${label}</span></button>`
    : `<span>${icon('thermo', 16)}<span>${label}</span></span>`;
  const chart = source
    ? `<button class="bare" data-action="temperature-chart" data-slot="${slot}" title="График · ${title}" aria-label="График · ${title}" aria-haspopup="dialog">${icon('graph', 16)}</button>`
    : '';
  return `<div class="metric home-temperature" data-pult-temperature="${slot}" title="${title}">
    <div class="temperature-heading">${heading}${chart}</div>
    ${sensor ? `<strong data-pult-temperature-value>${fmt(sensor.temperatureC)}<small> °C</small></strong>` : `<strong class="temperature-empty" data-pult-temperature-value>${source ? 'Нет свежих данных' : 'Не выбран'}</strong>`}
    ${humidityReading(sensor?.humidityPct)}
  </div>`;
}
/** @brief Render the home status header. */
export function hero(s: State) {
  const start = `<section class="panel hero${s.data?.online ? '' : ' offline'}"><div class="dots"></div>${homeArt(s)}
    <div class="summary">${homePicker(s)}`;
  if (!s.data)
    return (
      start +
      `<div class="protection dim">${icon('wifi', 18)} Нет данных от хаба</div></div></section>`
    );
  const { devices, online } = s.data;
  const security = securitySummary(s.data);
  const { primary, secondary, inside, outdoors } = homeTemperature(s.data);
  const measures = [];
  if (s.data!.pult) {
    const editable = s.user.isAdmin && s.home.canConfigure && online;
    if (editable || primary!.source || !secondary!.source)
      measures.push(temperatureMetric(primary!, 'primary', editable));
    if (editable || secondary!.source)
      measures.push(temperatureMetric(secondary!, 'secondary', editable));
  } else if (inside)
    measures.push(
      metric(
        'thermo',
        inside.room || inside.name,
        fmt(inside.temperatureC),
        ' °C',
        inside.humidityPct,
      ),
    );
  if (outdoors)
    measures.push(
      metric('meteo', 'На улице', fmt(outdoors.temperatureC), ' °C', outdoors.humidityPct),
    );
  if (measures.length < 3)
    measures.push(
      metric(
        'dashboard',
        'Устройства',
        devices.filter((d: Channel) => d.online).length,
        ' / ' + devices.length,
      ),
    );
  if (measures.length < 2) measures.push(metric('scenes', 'Сценарии', s.data!.scenes.length, ''));
  return `${start}
 ${
   security
     ? `<button class="bare protection ${security.tone || 'gold'}" data-action="security">${icon('shield', 18)}${security.label}${icon('right', 14)}</button>`
     : `<div class="protection ${online ? 'mint' : 'red'}">${icon('wifi', 18)}${online ? 'Хаб на связи' : 'Хаб недоступен'}</div>`
 }
 <div class="metrics">${measures.join('')}</div>
 </div></section>`;
}
/** @brief Render the action for a quick scenario. */
function sceneCard(scene: Scene, i: number, compact = false) {
  const art = sceneArtwork(scene);
  return `<button data-scene="${i}" data-command-base="${esc(scene.commandBase || '')}" data-scene-color="${art.color}" data-scene-icon="${art.icon}" class="scene${compact ? ' quick' : ''}" ${!scene.writable ? 'disabled' : ''}>
 ${art.svg}<strong>${esc(scene.name)}</strong>
 ${compact ? '' : `<span class="desc">${esc(scene.description)}</span>`}
 <span class="run">${compact ? '' : 'Запустить сценарий'}${icon(scene.writable ? 'play' : 'lock', 16)}</span></button>`;
}
/** @brief Format the most recent channel state for display. */
export function stateLabel(d: Channel) {
  if (!d.online) return 'Нет связи';
  switch (d.controller) {
    case 'lights':
      return label(d.value, 'Включён', 'Выключен');
    case 'sockets':
      return label(d.value, 'Включена', 'Выключена');
    case 'security':
      if (d.triggered) return 'Тревога';
      if (d.tile?.module?.data.phase === 'entry_delay') return 'Время на снятие';
      if (d.tile?.module?.data.phase === 'exit_delay') return 'Время на выход';
      return label(d.value, 'Под охраной', 'Охрана снята');
    case 'leaks':
      return label(d.value, 'Протечка', 'Сухо');
    case 'irrigation':
      return label(d.valveActual ?? d.actual, 'Идёт полив', 'Полив остановлен');
    case 'power':
      return label(d.value, 'Все фазы в норме', 'Сбой питания');
    case 'heating':
      if (d.value === false) return 'Автоматика выключена';
      return label(d.actual, 'Идёт нагрев', 'Ожидание');
    case 'thermostats':
      return thermostatDisplay(d).caption;
    case 'tanks':
      return label(d.pumpActual, 'Насос включён', 'Насос выключен');
    default:
      return '';
  }
}
/** @brief Select a status color from the channel state. */
export function tone(d: Channel) {
  if (!d.online) return 'off';
  if (
    d.triggered ||
    (d.controller === 'leaks' && d.value === true) ||
    (d.controller === 'power' && d.value === false)
  )
    return 'fault';
  if (d.controller === 'lights') return d.value ? 'hot' : 'off';
  if (d.controller === 'heating') return d.actual ? 'hot' : 'off';
  if (d.controller === 'thermostats') {
    const { state } = thermostatDisplay(d);
    if (state === 'unknown' || state === 'off' || state === 'waiting') return 'off';
    if (state === 'error') return 'fault';
    return d.mode === 'cooling' ? 'ok' : 'hot';
  }
  if (d.controller === 'sockets') return d.value ? 'ok' : 'off';
  return 'ok';
}
export const symbol = (d: Channel) =>
  d.icon || (d.controller === 'security' ? 'shield' : d.controller);
/** @brief Drop filters whose options disappeared after a room rename or device removal. */
export function reconcileFilters(s: State) {
  if (!s.data?.online) return;
  const { devices } = s.data;
  if (s.room && !devices.some((device) => device.room === s.room)) {
    s.room = '';
    s.filteredPosition = 0;
  }
  if (s.filter !== 'Все' && !devices.some((device) => family[device.controller] === s.filter)) {
    s.filter = 'Все';
    s.filteredPosition = 0;
  }
}
/** @brief Apply the active room and category filters. */
export function visibleDevices(s: State) {
  return orderedTiles(
    s.data!.devices.filter(
      (d: Channel) =>
        (!s.room || s.room === d.room) && (s.filter === 'Все' || s.filter === family[d.controller]),
    ),
    s.layouts.get(s.home.id)?.order || [],
  );
}
/** @brief Render the main home overview and device grid. */
export function dashboard(s: State) {
  const filtered = visibleDevices(s);
  const { scenes, devices } = s.data!;
  const quick = sceneIds
    .map((id: string) => scenes.findIndex((scene: Scene) => scene.id === id))
    .filter((i: number) => i >= 0);
  const categories = [
    'Все',
    ...new Set(devices.map((d: Channel) => family[d.controller]).filter(Boolean)),
  ];
  const rooms = [...new Set(devices.map((d: Channel) => d.room).filter(Boolean))];
  const summary = `<div class="overview">${hero(s)}<section class="panel quick-panel"><div class="row"><h2>Быстрые сценарии</h2><button class="bare link" data-tab="scenes">Все ${icon('arrow', 16)}</button></div>
 ${
   quick.length
     ? quick.map((i: number) => sceneCard(scenes[i], i, true)).join('')
     : empty('Сценариев пока нет', '', 'scenes')
 }</section></div>`;
  const grid = `<div class="toolbar"><h2>Устройства <b>${filtered.length}</b></h2>
 <div class="filters">${categories.map((f) => `<button data-filter="${f}" aria-pressed="${f === s.filter}">${f}</button>`).join('')}</div>
 <span class="spacer"></span>
 <div class="tile-pager" role="group" aria-label="Страницы устройств" hidden></div>
 <label class="picker">${icon('room', 17)}<select aria-label="Комната" id="room"><option value="">Все комнаты</option>${rooms.map((r) => `<option ${s.room === r ? 'selected' : ''} value="${esc(r)}">${esc(r)}</option>`).join('')}</select>${icon('down', 16)}</label></div>
 <div class="tile-window">
 <div class="devices pult-grid pult-page">${filtered.length ? '' : empty('Устройств нет', 'Проверьте выбранную комнату и категорию.', 'settings')}</div>
 <div class="edge-prompt previous" aria-hidden="true">${icon('left')}</div>
 <div class="edge-prompt next" aria-hidden="true">${icon('right')}</div>
 </div>`;
  return { summary, grid };
}
/** @brief Render the available scenarios. */
export function sceneList(s: State) {
  return `<div class="scenes">${s.data!.scenes.map((a, i: number) => sceneCard(a, i)).join('') || empty('Нет сценариев для этого дома', '', 'scenes')}</div>`;
}
/** @brief Render the account and home permission list. */
export function people(s: State) {
  if (!s.users) return empty('Загрузка пользователей…', '', 'users');
  return `<section class="panel directory"><table><thead><tr><th>Пользователь</th><th>Права в облаке</th><th>Доступные дома</th><th>Уведомления</th></tr></thead><tbody>${s
    .users!.users.map(
      (u, i: number) => `<tr>
 <td><div class="person">${avatar(u, i, s.demo ? u.avatar : null)}<div><strong>${esc(u.name)}</strong><small>${esc(u.username)}</small></div></div></td>
 <td><span class="${u.isAdmin ? 'mint' : ''}">${u.isAdmin ? 'Администратор' : 'Пользователь'}</span></td>
 <td>${
   s
     .users!.homes.filter((h) => u.homeIds.includes(h.id))
     .map((h) => `<span class="tag">${icon('home', 15)}${esc(h.name)}</span>`)
     .join('') || '—'
 }</td>
 <td><span class="notify ${u.notificationsEnabled ? 'mint' : 'dim'}">${icon('bell', 17)}${u.notificationsEnabled ? 'Включены' : 'Отключены'}</span></td></tr>`,
    )
    .join('')}</tbody></table></section>`;
}
/** @brief Render recent cloud events. */
export function events(s: State) {
  if (!s.events?.length) return empty('Событий пока нет', '', 'events');
  return `<section class="panel log">${s.events.map((e) => `<div class="event"><span class="dim">${new Date(e.at).toLocaleDateString('ru-RU')} · ${time(e.at)}</span><span class="log-ico ${['error', 'failed', 'rejected'].includes(e.status) ? 'red' : 'mint'}">${icon(['error', 'failed', 'rejected'].includes(e.status) ? 'alert' : 'check', 17)}</span><div><strong>${esc(e.operation)}</strong><small>${esc(e.target)}</small></div><span>${esc(e.actorName)}</span></div>`).join('')}</section>`;
}
