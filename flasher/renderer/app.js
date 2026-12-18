'use strict';

const $ = (selector) => document.querySelector(selector);
const api = window.fcplcn;
const fields = {
  profile: $('#profile'),
  port: $('#port'),
  monitorPort: $('#monitor-port'),
  flashBaud: $('#flash-baud'),
  bootBaud: $('#boot-baud'),
  monitorBaud: $('#monitor-baud'),
  command: $('#serial-input'),
  ending: $('#ending'),
};
const state = {
  info: null,
  profiles: [],
  profile: '',
  ports: [],
  portsKnown: false,
  port: '',
  scanning: false,
  pendingRun: null,
  operation: null,
  stopRequested: false,
  choosing: false,
  serial: { connected: false, connecting: false },
  serialPending: false,
  sending: false,
  activeTab: 'firmware',
  diagnostics: [],
};

const updater = {
  supported: ['updateCheck', 'updateStart', 'updateCancel', 'onUpdateProgress'].every((name) => typeof api?.[name] === 'function'),
  checking: false,
  currentVersion: '',
  offer: null,
  pending: false,
  view: 'offer',
  active: false,
  phase: 'download',
  received: 0,
  total: 0,
  detail: '',
  message: '',
  cancelRequested: false,
};

const actionLabels = {
  tools: 'Подготовка ESP-IDF',
  build: 'Сборка прошивки',
  clean: 'Очистка сборки',
  flash: 'Запись прошивки',
};
const progressLabels = {
  tools: {
    icon: '#icon-tools',
    aria: 'Выполнение этапов подготовки ESP-IDF',
    start: 'Проверка окружения',
    success: 'Инструменты готовы',
    detail: 'Подготовка ESP-IDF завершена',
    cancelled: 'Подготовка остановлена',
    failed: 'Подготовка завершилась с ошибкой',
    diagnosticTitle: 'Ошибка подготовки ESP-IDF',
    diagnosticSource: 'Сообщение установщика',
  },
  build: {
    icon: '#icon-build',
    aria: 'Выполнение текущего этапа сборки',
    start: 'Подготовка сборки',
    success: 'Комплект прошивки готов',
    cancelled: 'Сборка остановлена',
    failed: 'Сборка завершилась с ошибкой',
    diagnosticTitle: 'Ошибка сборки',
    diagnosticSource: 'Сообщение сборщика',
  },
  clean: {
    icon: '#icon-clean',
    aria: 'Прогресс очистки каталога сборки',
    start: 'Подготовка очистки',
    success: 'Каталог сборки очищен',
    detail: 'Следующая сборка с нуля',
    cancelled: 'Очистка остановлена',
    failed: 'Очистка завершилась с ошибкой',
    diagnosticTitle: 'Ошибка очистки сборки',
    diagnosticSource: 'Сообщение очистки',
  },
};

function status(id, level, text) {
  const element = $(id);
  element.dataset.level = level;
  element.textContent = text;
  element.title = text;
}

function errorText(error) {
  return String(error?.message || error || 'Неизвестная ошибка')
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
}

function formatUpdateBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} ${units[unit]}`;
}

function updateIdle() {
  return !busy() && !state.serialPending && !state.serial.connecting && !state.sending && !$('#diagnostic-dialog').open;
}

function renderUpdateIndicator() {
  const button = $('#update-indicator');
  button.hidden = !updater.supported;
  if (!updater.supported) return;
  const version = updater.currentVersion ? `v${updater.currentVersion}` : 'Проверить версию';
  button.dataset.available = String(Boolean(updater.offer));
  $('#update-indicator-text').textContent = updater.offer
    ? `${version} · Обновление`
    : updater.checking && !updater.currentVersion ? 'Проверка…' : version;
  const hint = updater.offer
    ? `Доступно обновление до ${updater.offer.version}`
    : updater.checking ? 'Проверяю обновления…' : 'Проверить обновления';
  button.title = `${version} · ${hint}`;
  button.setAttribute('aria-label', button.title);
  button.disabled = updater.checking || !updateIdle() || $('#update-dialog').open;
}

function renderUpdateDialog() {
  const { offer, active, view, phase } = updater;
  const titles = {
    offer: 'Доступно обновление',
    checking: 'Проверка обновлений',
    current: 'Установлена последняя версия',
    'check-error': 'Не удалось проверить обновления',
    'install-error': 'Не удалось установить обновление',
    error: 'Не удалось обновить приложение',
  };
  $('#update-title').textContent = active ? 'Обновление приложения' : titles[view];
  $('#update-versions').hidden = !offer;
  $('#update-size-row').hidden = !offer;
  if (offer) {
    $('#update-current-version').textContent = updater.currentVersion || '—';
    $('#update-new-version').textContent = offer.version;
    $('#update-size').textContent = formatUpdateBytes(offer.size);
    $('#update-size').title = Number.isFinite(offer.size) ? `${offer.size.toLocaleString('ru-RU')} байт` : '';
  }

  const checking = view === 'checking';
  const downloading = active && phase === 'download';
  const progress = $('#update-progress');
  $('#update-progress-section').hidden = !active && !checking;
  const phaseLabels = {
    download: 'Загрузка обновления',
    verify: 'Проверка контрольной суммы',
    install: 'Установка обновления',
    restart: 'Перезапуск приложения',
  };
  $('#update-phase').textContent = active ? phaseLabels[phase] : 'Проверяю доступные версии';
  const determinate = downloading && Number.isFinite(updater.total) && updater.total > 0;
  if (determinate) {
    const percent = Math.floor(Math.min(updater.received, updater.total) / updater.total * 100);
    progress.value = percent;
    $('#update-percent').textContent = `${percent}%`;
  } else {
    progress.removeAttribute('value');
    $('#update-percent').textContent = '';
  }
  $('#update-bytes').hidden = !downloading;
  $('#update-bytes').textContent = `${formatUpdateBytes(updater.received)} / ${updater.total > 0 ? formatUpdateBytes(updater.total) : '—'}`;
  $('#update-bytes').title = `${updater.received.toLocaleString('ru-RU')}${updater.total > 0 ? ` / ${updater.total.toLocaleString('ru-RU')}` : ''} байт`;
  $('#update-detail').hidden = !active || !updater.detail;
  $('#update-detail').textContent = updater.detail;

  const error = !active && view.endsWith('error');
  const description = $('#update-description');
  description.dataset.level = error ? 'error' : 'idle';
  description.textContent = updater.message || (active ? '' : view === 'offer'
    ? 'После установки приложение перезапустится.'
    : view === 'current' && updater.currentVersion ? `Текущая версия ${updater.currentVersion}.` : '');
  description.hidden = !description.textContent;
  const primary = $('#update-primary');
  primary.hidden = active || (!offer && view !== 'check-error') || checking;
  primary.disabled = active || checking;
  primary.querySelector('span').textContent = error ? 'Повторить' : 'Обновить';
  const secondary = $('#update-secondary');
  secondary.hidden = active && !downloading;
  secondary.disabled = updater.cancelRequested;
  secondary.textContent = downloading
    ? updater.cancelRequested ? 'Отмена…' : 'Отменить'
    : view === 'offer' ? 'Позже' : 'Закрыть';
  $('#update-close').hidden = active;
}

function presentUpdate() {
  if (!updater.supported) return;
  const dialog = $('#update-dialog');
  if (dialog.open) {
    updater.pending = false;
    renderUpdateDialog();
  } else if (updater.pending && updateIdle()) {
    updater.pending = false;
    renderUpdateDialog();
    dialog.showModal();
  }
}

async function checkUpdate(manual = false) {
  if (!updater.supported || updater.checking || updater.active) return;
  updater.checking = true;
  updater.message = '';
  if (manual) {
    updater.view = 'checking';
    updater.pending = true;
  }
  updateControls();
  try {
    const result = await api.updateCheck();
    if (typeof result?.currentVersion === 'string') updater.currentVersion = result.currentVersion;
    updater.offer = result?.available === true && typeof result.version === 'string' && result.version
      ? { version: result.version, size: Number.isFinite(result.size) && result.size > 0 ? result.size : null }
      : null;
    const interested = !manual || $('#update-dialog').open || updater.pending;
    if (result?.installError) {
      updater.view = 'install-error';
      updater.message = errorText(result.installError);
      updater.pending = true;
    } else if (updater.offer) {
      updater.view = 'offer';
      updater.pending = interested;
    } else if (manual && interested) {
      updater.view = result?.error ? 'check-error' : 'current';
      updater.message = result?.error ? errorText(result.error) : '';
      updater.pending = true;
    }
  } catch (error) {
    if (manual && ($('#update-dialog').open || updater.pending)) {
      updater.view = 'check-error';
      updater.message = errorText(error);
      updater.pending = true;
    }
  } finally {
    updater.checking = false;
    updateControls();
  }
}

function requestUpdate() {
  if (!updater.supported || updater.checking || !updateIdle()) return;
  if (!updater.offer) {
    void checkUpdate(true);
    return;
  }
  if (!updater.view.endsWith('error')) updater.view = 'offer';
  updater.pending = true;
  updateControls();
}

function updateProgress(progress) {
  if (!updater.active || !['download', 'verify', 'install'].includes(progress?.phase)) return;
  if (updater.phase !== 'download' && progress.phase === 'download') return;
  if (updater.phase === 'restart') return;
  updater.phase = progress.phase;
  if (Number.isFinite(progress.received) && progress.received >= 0) updater.received = progress.received;
  if (Number.isFinite(progress.total) && progress.total > 0) updater.total = progress.total;
  updater.detail = typeof progress.detail === 'string' ? progress.detail : '';
  renderUpdateDialog();
}

async function beginUpdate() {
  if (!updater.offer || !updateIdle() || updater.checking) return;
  Object.assign(updater, {
    active: true,
    phase: 'download',
    received: 0,
    total: updater.offer.size || 0,
    detail: '',
    message: '',
    cancelRequested: false,
  });
  updateControls();
  try {
    const result = await api.updateStart();
    if (result?.ok) {
      updater.phase = 'restart';
      updater.detail = '';
      updater.message = '';
      updateControls();
      return;
    }
    updater.active = false;
    updater.view = result?.cancelled ? 'offer' : 'error';
    updater.message = result?.cancelled ? 'Загрузка отменена.' : errorText(result?.error || 'Обновление завершилось с ошибкой.');
  } catch (error) {
    updater.active = false;
    updater.view = 'error';
    updater.message = errorText(error);
  } finally {
    updater.cancelRequested = false;
    updateControls();
  }
}

async function cancelUpdate() {
  if (!updater.active || updater.phase !== 'download' || updater.cancelRequested) return;
  updater.cancelRequested = true;
  renderUpdateDialog();
  try {
    const result = await api.updateCancel();
    if (result === false || result?.ok === false) throw new Error(result?.error || 'Не удалось отменить загрузку.');
  } catch (error) {
    if (!updater.active) return;
    updater.cancelRequested = false;
    updater.message = errorText(error);
    renderUpdateDialog();
  }
}

function dismissUpdate() {
  if (updater.active) {
    if (updater.phase === 'download') void cancelUpdate();
  } else {
    updater.pending = false;
    $('#update-dialog').close();
  }
}

function progressAction(action) {
  return Object.hasOwn(progressLabels, action);
}

function showRunPanel(action) {
  const progress = progressAction(action);
  $('#build-progress-panel').hidden = !progress;
  $('#build-output-panel').hidden = progress;
  if (progress) {
    $('#compile-title span').textContent = actionLabels[action];
    $('#compile-title use').setAttribute('href', progressLabels[action].icon);
    $('#compile-progress').setAttribute('aria-label', progressLabels[action].aria);
  }
}

function operationStatus(action, level, text) {
  if (progressAction(action)) {
    $('#build-progress-panel').dataset.level = level;
    status('#compile-status', level, text);
  } else {
    status('#build-status', level, text);
  }
}

function progressText(label, detail, fullDetail = detail) {
  $('#progress-stage').textContent = label;
  $('#progress-detail').textContent = detail;
  $('#progress-detail').title = fullDetail;
  $('#progress-detail').hidden = !detail;
}

function compactBuildDetail(detail) {
  const object = detail.match(/^(.*?)Building (?:CXX|C|ASM) object (.+)$/);
  if (object) {
    const name = object[2].split(/[\\/]/).pop().replace(/\.(?:obj|o)$/, '');
    return object[1] + name;
  }
  return detail;
}

function operationProgress(action, progress) {
  const { phase, completed, total, label, detail, jobs, retry } = progress || {};
  const meter = $('#compile-progress');
  const determinate = Number.isFinite(completed) && completed >= 0 && Number.isFinite(total) && total > 0;
  const stage = phase === 'compile' ? 'Компиляция и компоновка' : String(label || actionLabels[action]);
  let mode = '';
  if (action === 'build' && phase !== 'package' && Number.isSafeInteger(jobs) && jobs > 0) {
    mode = retry ? 'Повтор в один поток' : `Потоков: ${jobs}`;
  }
  const fullDetail = String(detail || '');
  let visibleDetail = action === 'build' ? compactBuildDetail(fullDetail) : fullDetail;
  if (action === 'clean' && fullDetail.length > 90) {
    const segments = fullDetail.split(/[\\/]/);
    if (segments.length > 3) visibleDetail = `…/${segments.slice(-3).join('/')}`;
  }
  progressText([stage, mode].filter(Boolean).join(' · '), visibleDetail, fullDetail);
  if (determinate) {
    const done = Math.min(completed, total);
    const percent = Math.floor(done / total * 100);
    if (done === total) {
      // The last reported task or stage still awaits a successful operation exit.
      meter.removeAttribute('value');
      $('#progress-percent').textContent = '…';
    } else {
      meter.value = percent;
      $('#progress-percent').textContent = `${percent}%`;
    }
    $('#progress-count').textContent = `${done} / ${total}`;
    $('#progress-count').hidden = false;
  } else {
    meter.removeAttribute('value');
    $('#progress-percent').textContent = '—';
    $('#progress-count').hidden = true;
  }
}

function resetOperationProgress(action, profile) {
  state.diagnostics = [];
  $('#build-errors').hidden = true;
  operationStatus(action, 'busy', 'Выполняется');
  operationProgress(action, { label: progressLabels[action].start, detail: action === 'tools' ? '' : profile?.name || '' });
}

function finishOperationProgress(action, level, label, detail = '') {
  const meter = $('#compile-progress');
  if (level === 'ok') {
    meter.value = 100;
    $('#progress-percent').textContent = '100%';
    if (action === 'build') $('#progress-count').hidden = true;
  } else if (!meter.hasAttribute('value')) {
    // Stop the indefinite animation when the process has terminated.
    meter.value = 0;
    if (action !== 'tools' && $('#progress-percent').textContent === '…') $('#progress-percent').textContent = '—';
  }
  progressText(label, detail);
  operationStatus(action, level, level === 'ok' ? 'Готово' : level === 'warning' ? 'Остановлено' : 'Ошибка');
}

function diagnosticLocation(diagnostic) {
  return [
    diagnostic.file || '',
    diagnostic.line ? diagnostic.line : '',
    diagnostic.column ? diagnostic.column : '',
  ].filter(Boolean).join(':');
}

function diagnosticText() {
  return state.diagnostics.map((diagnostic) => [diagnosticLocation(diagnostic), diagnostic.message].filter(Boolean).join('\n')).join('\n\n');
}

function showDiagnostics(action, result) {
  const diagnostics = Array.isArray(result?.diagnostics) ? result.diagnostics : [];
  state.diagnostics = diagnostics.filter((item) => item && typeof item.message === 'string' && item.message.trim());
  if (!state.diagnostics.length) {
    state.diagnostics = [{ message: errorText(result?.error || progressLabels[action].failed) }];
  } else if (action === 'tools' && result?.error) {
    // Preserve the installer guidance (including manual sudo steps) even when
    // the backend also extracts a more specific diagnostic from the output.
    const guidance = errorText(result.error);
    if (!state.diagnostics.some(({ message }) => message.includes(guidance))) state.diagnostics.push({ message: guidance });
  }
  const list = $('#diagnostic-list');
  const items = state.diagnostics.map((diagnostic) => {
    const item = document.createElement('article');
    item.className = 'diagnostic-item';
    const file = document.createElement(diagnostic.file ? 'code' : 'h3');
    file.textContent = diagnostic.file || progressLabels[action].diagnosticSource;
    item.append(file);
    if (diagnostic.line || diagnostic.column) {
      const location = document.createElement('span');
      location.className = 'diagnostic-location';
      location.textContent = [
        diagnostic.line ? `Строка ${diagnostic.line}` : '',
        diagnostic.column ? `Столбец ${diagnostic.column}` : '',
      ].filter(Boolean).join(' · ');
      item.append(location);
    }
    const message = document.createElement('p');
    message.className = 'diagnostic-message';
    message.textContent = diagnostic.message;
    item.append(message);
    return item;
  });
  list.replaceChildren(...items);
  $('#diagnostic-title').textContent = progressLabels[action].diagnosticTitle;
  $('#diagnostic-summary').textContent = `Сообщений об ошибках: ${state.diagnostics.length}`;
  $('#build-errors').hidden = false;
  const dialog = $('#diagnostic-dialog');
  if (!dialog.open) dialog.showModal();
  list.scrollTop = 0;
}

// Rendering whole text nodes keeps serial data and process output separate from HTML.
// Keep a bounded history for long-running builds and continuous serial monitoring.
function makeLog(id, clearButton, copyButton, autoFollow) {
  const element = $(id);
  const placeholder = element.textContent;
  let content = '';
  let frame = null;
  let follow = true;
  const limit = 500000;

  function draw() {
    frame = null;
    element.textContent = content || placeholder;
    if (follow && autoFollow()) element.scrollTop = element.scrollHeight;
    $(clearButton).disabled = !content;
    $(copyButton).disabled = !content;
  }

  function schedule() {
    if (frame === null) frame = requestAnimationFrame(draw);
  }

  element.addEventListener('scroll', () => {
    follow = element.scrollHeight - element.scrollTop - element.clientHeight < 28;
  });

  return {
    append(text) {
      if (typeof text !== 'string' || !text) return;
      const clean = text
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\r\n|\r/g, '\n')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
      content += clean;
      if (content.length > limit) {
        const firstNewline = content.indexOf('\n', content.length - limit);
        content = content.slice(firstNewline > -1 ? firstNewline + 1 : -limit);
      }
      schedule();
    },
    clear() {
      content = '';
      follow = true;
      schedule();
    },
    follow() {
      follow = true;
      schedule();
    },
    text: () => content,
  };
}

const buildLog = makeLog('#build-log', '#clear-build', '#copy-build', () => true);
const serialLog = makeLog('#serial-log', '#clear-serial', '#copy-serial', () => $('#autoscroll').checked);

function busy() {
  return Boolean(state.pendingRun || state.operation || state.choosing || updater.active);
}

function selectedProfile() {
  return state.profiles.find((item) => item.id === state.profile);
}

function selectedPort() {
  return state.ports.find((item) => item.path === state.port);
}

function setTab(tab, keyboard = false) {
  if (!['firmware', 'monitor'].includes(tab)) return;
  state.activeTab = tab;
  for (const button of document.querySelectorAll('[data-tab]')) {
    const active = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    $(`#${button.dataset.tab}-panel`).hidden = !active;
    if (keyboard && active) button.focus();
  }
  if (tab === 'monitor' && $('#autoscroll').checked) serialLog.follow();
}

function option(value, label) {
  const item = document.createElement('option');
  item.value = value;
  item.textContent = label;
  return item;
}

function portLabel(port) {
  return port.description && !port.description.includes(port.path)
    ? `${port.path} · ${port.description}`
    : port.manufacturer
      ? `${port.path} · ${port.manufacturer}`
      : port.path;
}

function renderPorts() {
  for (const select of [fields.port, fields.monitorPort]) {
    const choices = [];
    if (!state.port) choices.push(option('', state.ports.length ? 'Выберите порт' : 'Порты не найдены'));
    if (state.port && !selectedPort()) choices.push(option(state.port, `${state.port} · недоступен`));
    for (const port of state.ports) choices.push(option(port.path, portLabel(port)));
    select.replaceChildren(...choices);
    select.value = state.port;
    select.title = selectedPort() ? portLabel(selectedPort()) : state.port;
  }
  const port = selectedPort();
  const detail = $('#port-detail');
  detail.textContent = state.serial.connected
    ? 'Монитор отключится автоматически при записи'
    : port
      ? [port.manufacturer || port.description, port.serialNumber].filter(Boolean).join(' · ') || 'Последовательный порт'
      : state.port
        ? 'Порт недоступен'
        : state.ports.length
          ? 'Выберите подключённый контроллер'
          : 'Подключите контроллер';
  detail.title = detail.textContent;
}

function profileDetail() {
  const profile = selectedProfile();
  const detail = $('#profile-detail');
  detail.dataset.ready = String(profile?.coldBuildPending === true || profile?.bundleReady === true);
  if (profile?.coldBuildPending === true) {
    detail.textContent = 'Готов к сборке с нуля';
    detail.title = profile.bundleReady === true
      ? `Следующая сборка с нуля. Готовый комплект прошивки доступен для записи${profile.bundle ? ` · ${profile.bundle}` : ''}`
      : detail.textContent;
  } else {
    detail.textContent = profile?.bundleReady === true
      ? 'Комплект прошивки готов'
      : profile?.id === 'universal'
        ? 'Выбор платы при первом запуске'
        : profile ? 'Фиксированный профиль платы' : 'Выберите модель платы';
    detail.title = profile?.bundle || detail.textContent;
  }
}

function updateControls() {
  const active = busy();
  const ready = Boolean(api && state.info);
  const profile = selectedProfile();
  const portAvailable = state.portsKnown && Boolean(selectedPort());
  const connected = state.serial.connected === true;
  const connecting = state.serial.connecting === true;
  const serialLocked = state.serialPending || connecting;
  const flashing = state.pendingRun === 'flash' || state.operation === 'flash';
  const flashReady = state.info?.flashReady ?? state.info?.toolchainReady;
  const sdkReady = state.info?.sdkReady ?? state.info?.toolchainReady;
  fields.profile.disabled = !ready || active;
  fields.flashBaud.disabled = !ready || active;
  fields.port.disabled = !api || active || connected || serialLocked;
  fields.monitorPort.disabled = !api || active || connected || serialLocked;
  fields.bootBaud.disabled = active || connected || serialLocked || !api;
  fields.monitorBaud.disabled = fields.bootBaud.disabled;
  $('#refresh-ports').disabled = !api || active || state.scanning;
  $('#refresh-monitor').disabled = $('#refresh-ports').disabled;
  $('#choose-source').disabled = !api || active;
  $('#prepare-tools').disabled = !ready || active;
  $('#prepare-tools').title = state.info?.toolchainReady
    ? 'Проверить и при необходимости обновить инструменты'
    : 'Установить инструменты сборки и записи прошивки';
  $('#clean').disabled = !ready || active || !profile;
  $('#build').disabled = !ready || active || !sdkReady || !profile;
  $('#flash').disabled = !ready || active || serialLocked || !flashReady || !portAvailable || !profile || profile.bundleReady === false;
  $('#flash').title = !portAvailable ? 'Выберите USB-порт' : profile?.bundleReady === false ? 'Сначала соберите прошивку' : connected ? 'Отключить монитор и записать прошивку' : 'Записать выбранный комплект прошивки';
  const action = state.pendingRun || state.operation;
  $('#stop').hidden = !action || action === 'clean';
  $('#stop').disabled = state.stopRequested || action === 'clean';

  const connect = $('#connect');
  connect.classList.toggle('disconnect', connected || connecting);
  connect.querySelector('span').textContent = connecting ? 'Отменить' : connected ? 'Отключить' : 'Подключить';
  connect.disabled = !api || state.serialPending || (connected ? active : !connecting && (active || !portAvailable));
  fields.command.disabled = !connected || state.sending || flashing || updater.active;
  fields.ending.disabled = fields.command.disabled;
  $('#send').disabled = fields.command.disabled || (!fields.command.value && fields.ending.value === 'none');
  $('#monitor-dot').hidden = !connected;
  profileDetail();
  presentUpdate();
  renderUpdateIndicator();
}

function applyInfo(info) {
  state.info = info;
  state.profiles = Array.isArray(info.profiles) ? info.profiles : [];
  if (!selectedProfile()) state.profile = state.profiles.find(({ id }) => id === 'universal')?.id || state.profiles[0]?.id || '';
  fields.profile.replaceChildren(...state.profiles.map((profile) => option(profile.id, profile.name)));
  fields.profile.value = state.profile;
  $('#source').textContent = info.source || 'Папка не выбрана';
  $('#source').title = info.source || '';
  const product = `${info.product?.name || 'FCPLCn'} Flasher`;
  $('#product-name').textContent = product;
  $('#product-name').title = info.product?.fullName || product;
  document.title = product;
  $('#platform span').textContent = info.platform === 'darwin' ? 'На этом Mac' : info.platform === 'linux' ? 'На этом Linux' : info.platform === 'win32' ? 'На Windows' : 'Локально';
  status('#tools-status', info.toolchainReady ? 'ok' : 'warning', info.toolchainReady ? 'Инструменты готовы' : 'Требуются инструменты');
  updateControls();
}

async function loadInfo() {
  try {
    applyInfo(await api.info());
  } catch (error) {
    state.info = null;
    status('#tools-status', 'error', 'Инструменты недоступны');
    const message = errorText(error);
    $('#tools-status').title = message;
    if (!$('#diagnostic-dialog').open) {
      showRunPanel('log');
      status('#build-status', 'error', 'Не удалось получить сведения');
    }
    buildLog.append(`\n${message}\n`);
    updateControls();
  }
}

async function refreshPorts() {
  if (!api || state.scanning || busy() || state.serial.connecting) return;
  state.scanning = true;
  updateControls();
  try {
    const listed = await api.ports();
    const ports = Array.isArray(listed) ? listed.filter((port) => typeof port.path === 'string') : [];
    const signature = (entries) => JSON.stringify(entries.map(
      ({ path, manufacturer, description, serialNumber }) => [path, manufacturer, description, serialNumber],
    ));
    // Keep an open select dropdown intact when the periodic USB scan reports the same devices.
    if (!state.portsKnown || signature(ports) !== signature(state.ports)) {
      state.ports = ports;
      if (!state.port && state.ports.length === 1) state.port = state.ports[0].path;
      renderPorts();
    }
    state.portsKnown = true;
  } catch (error) {
    state.portsKnown = false;
    const message = errorText(error);
    $('#port-detail').textContent = message;
    $('#port-detail').title = message;
    if (!state.serial.connected && !state.serial.connecting) status('#serial-status', 'error', message);
  } finally {
    state.scanning = false;
    updateControls();
  }
}

async function chooseSource() {
  if (busy() || !api?.chooseSource) return;
  state.choosing = true;
  updateControls();
  try {
    const info = await api.chooseSource();
    if (info) applyInfo(info);
  } catch (error) {
    showRunPanel('log');
    status('#build-status', 'error', 'Не удалось выбрать исходники');
    buildLog.append(`\n${errorText(error)}\n`);
  } finally {
    state.choosing = false;
    updateControls();
  }
}

async function run(action) {
  if (!api || busy()) return;
  state.pendingRun = action;
  state.stopRequested = false;
  const profile = selectedProfile();
  const options = { profile: profile?.id };
  if (action !== 'clean') {
    Object.assign(options, {
      port: state.port,
      baud: Number(fields.flashBaud.value),
      monitorBaud: Number(fields.bootBaud.value),
    });
  }
  showRunPanel(action);
  if (progressAction(action)) {
    resetOperationProgress(action, profile);
  } else {
    buildLog.append(`\n— ${actionLabels[action]}${action === 'tools' ? '' : ` · ${profile?.name || ''}`}${action === 'flash' ? ` · ${state.port}` : ''} —\n`);
    buildLog.follow();
    operationStatus(action, 'busy', actionLabels[action]);
  }
  updateControls();
  try {
    const result = await api.run(action, options);
    if (!result?.ok) {
      failRun(action, result);
    } else if (progressAction(action)) {
      const labels = progressLabels[action];
      finishOperationProgress(action, 'ok', labels.success, labels.detail || profile?.name || '');
    } else {
      operationStatus(action, result.monitorError ? 'warning' : 'ok', result.monitorError ? 'Записано, монитор недоступен' : 'Прошивка записана');
    }
  } catch (error) {
    failRun(action, { error: errorText(error), diagnostics: error?.diagnostics, code: error?.code });
  } finally {
    state.pendingRun = null;
    state.operation = null;
    state.stopRequested = false;
    updateControls();
    await Promise.all([loadInfo(), refreshPorts()]);
  }
}

function failRun(action, result) {
  const cancelled = state.stopRequested || result?.code === 130 || result?.cancelled === true;
  const message = errorText(result?.error || (cancelled ? 'Операция прервана' : 'Операция завершилась с ошибкой'));
  if (progressAction(action)) {
    if (cancelled) {
      finishOperationProgress(action, 'warning', progressLabels[action].cancelled);
    } else {
      finishOperationProgress(action, 'error', progressLabels[action].failed, 'Сведения об ошибках доступны в окне диагностики.');
      showDiagnostics(action, result);
    }
  } else {
    operationStatus(action, cancelled ? 'warning' : 'error', cancelled ? 'Остановлено' : 'Ошибка');
    buildLog.append(`\n${message}\n`);
  }
}

async function stop() {
  if (!api || state.stopRequested) return;
  const action = state.pendingRun || state.operation;
  if (action === 'clean') return;
  state.stopRequested = true;
  operationStatus(action, 'busy', 'Остановка…');
  updateControls();
  try {
    await api.stop();
  } catch (error) {
    state.stopRequested = false;
    if (progressAction(action)) progressText('Не удалось остановить операцию', errorText(error));
    else buildLog.append(`\n${errorText(error)}\n`);
    updateControls();
  }
}

function serialState(next) {
  state.serial = next;
  if (next.connected && next.port) {
    state.port = next.port;
    if (next.baud != null) syncBaud(String(next.baud));
  }
  renderPorts();
  if (next.error) {
    status('#serial-status', 'error', 'Ошибка подключения');
    $('#serial-status').title = next.error;
    serialLog.append(`\n${next.error}\n`);
  } else if (next.connecting) {
    status('#serial-status', 'busy', 'Подключение…');
  } else if (next.connected) {
    status('#serial-status', 'ok', `На связи · ${next.baud || fields.monitorBaud.value}`);
  } else {
    status('#serial-status', 'idle', 'Отключён');
  }
  updateControls();
}

async function toggleConnection() {
  if (!api || state.serialPending) return;
  state.serialPending = true;
  updateControls();
  try {
    if (state.serial.connected || state.serial.connecting) await api.serialClose();
    else {
      status('#serial-status', 'busy', 'Подключение…');
      await api.serialOpen(state.port, Number(fields.monitorBaud.value));
    }
  } catch (error) {
    const message = errorText(error);
    status('#serial-status', 'error', 'Ошибка подключения');
    $('#serial-status').title = message;
    serialLog.append(`\n${message}\n`);
  } finally {
    state.serialPending = false;
    updateControls();
  }
}

function syncBaud(value) {
  if (![...fields.monitorBaud.options].some((item) => item.value === value)) {
    for (const select of [fields.monitorBaud, fields.bootBaud]) select.append(option(value, value));
  }
  fields.bootBaud.value = fields.monitorBaud.value = value;
}

async function send(event) {
  event.preventDefault();
  if (!api || !state.serial.connected || state.sending || updater.active) return;
  const text = fields.command.value;
  const ending = fields.ending.value;
  if (!text && ending === 'none') return;
  state.sending = true;
  updateControls();
  try {
    await api.serialSend(text, ending);
    fields.command.value = '';
  } catch (error) {
    serialLog.append(`\n${errorText(error)}\n`);
  } finally {
    state.sending = false;
    updateControls();
    fields.command.focus();
  }
}

async function copyLog(log, button) {
  if (!api || !log.text()) return;
  const use = button.querySelector('use');
  try {
    await api.copy(log.text());
    use.setAttribute('href', '#icon-check');
    button.title = 'Скопировано';
    setTimeout(() => {
      use.setAttribute('href', '#icon-copy');
      button.title = button.getAttribute('aria-label');
    }, 1400);
  } catch (error) {
    button.title = errorText(error);
  }
}

for (const button of document.querySelectorAll('[data-tab]')) {
  button.addEventListener('click', () => {
    setTab(button.dataset.tab);
    void refreshPorts();
  });
  button.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tab = event.key === 'Home' ? 'firmware' : event.key === 'End' ? 'monitor' : state.activeTab === 'firmware' ? 'monitor' : 'firmware';
    setTab(tab, true);
  });
}
fields.profile.addEventListener('change', () => {
  state.profile = fields.profile.value;
  updateControls();
});
for (const field of [fields.port, fields.monitorPort]) {
  field.addEventListener('change', () => {
    state.port = field.value;
    renderPorts();
    updateControls();
  });
}
for (const field of [fields.bootBaud, fields.monitorBaud]) field.addEventListener('change', () => syncBaud(field.value));
for (const id of ['#refresh-ports', '#refresh-monitor']) $(id).addEventListener('click', refreshPorts);
$('#choose-source').addEventListener('click', chooseSource);
$('#prepare-tools').addEventListener('click', () => run('tools'));
$('#clean').addEventListener('click', () => run('clean'));
$('#build').addEventListener('click', () => run('build'));
$('#flash').addEventListener('click', () => run('flash'));
$('#stop').addEventListener('click', stop);
$('#connect').addEventListener('click', toggleConnection);
$('#send-form').addEventListener('submit', send);
fields.command.addEventListener('input', updateControls);
fields.ending.addEventListener('change', updateControls);
$('#autoscroll').addEventListener('change', () => { if ($('#autoscroll').checked) serialLog.follow(); });
$('#clear-build').addEventListener('click', buildLog.clear);
$('#clear-serial').addEventListener('click', serialLog.clear);
$('#copy-build').addEventListener('click', (event) => copyLog(buildLog, event.currentTarget));
$('#copy-serial').addEventListener('click', (event) => copyLog(serialLog, event.currentTarget));
$('#build-errors').addEventListener('click', () => {
  if (state.diagnostics.length && !$('#diagnostic-dialog').open) $('#diagnostic-dialog').showModal();
});
$('#close-diagnostics').addEventListener('click', () => $('#diagnostic-dialog').close());
$('#dismiss-diagnostics').addEventListener('click', () => $('#diagnostic-dialog').close());
$('#diagnostic-dialog').addEventListener('close', () => {
  $('#build-errors').focus();
  updateControls();
});
$('#update-indicator').addEventListener('click', requestUpdate);
$('#update-primary').addEventListener('click', () => {
  if (updater.view === 'check-error') void checkUpdate(true);
  else void beginUpdate();
});
$('#update-secondary').addEventListener('click', dismissUpdate);
$('#update-close').addEventListener('click', dismissUpdate);
$('#update-dialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  dismissUpdate();
});
$('#update-dialog').addEventListener('close', () => {
  updater.pending = false;
  updateControls();
  $('#update-indicator').focus();
});
$('#copy-diagnostics').addEventListener('click', (event) => copyLog({ text: diagnosticText }, event.currentTarget));

if (api) {
  $('#choose-source').hidden = !api.chooseSource;
  api.onOutput((text) => {
    if (!$('#build-output-panel').hidden) buildLog.append(text);
  });
  api.onProgress?.((progress) => {
    const action = state.pendingRun || state.operation;
    if (!state.stopRequested && progressAction(action)) operationProgress(action, progress);
  });
  api.onOperation(({ action, running }) => {
    state.operation = running ? action : null;
    if (running) operationStatus(action, 'busy', progressAction(action) ? 'Выполняется' : actionLabels[action]);
    updateControls();
  });
  api.onSerialData(serialLog.append);
  api.onSerialState(serialState);
  api.onFlashed(({ port, monitorBaud }) => {
    state.port = port;
    syncBaud(String(monitorBaud));
    renderPorts();
    serialLog.append('\n— Прошивка записана. Ожидание запуска ПЛК —\n');
    status('#serial-status', 'busy', 'Подключение после прошивки…');
    setTab('monitor');
    updateControls();
  });
  updateControls();
  void loadInfo().then(() => {
    if (state.info) return api.rendererReady?.();
  }).catch((error) => console.error(error));
  void refreshPorts();
  setInterval(refreshPorts, 2200);
  if (updater.supported) {
    api.onUpdateProgress(updateProgress);
    void checkUpdate();
  }
} else {
  updateControls();
  status('#tools-status', 'error', 'Приложение недоступно');
  finishOperationProgress('build', 'error', 'Приложение недоступно', 'Запустите FCPLCn Flasher через отдельное приложение.');
}
