/**
 * @file app.ts
 * @brief Renderer state and controls for binary flashing, source builds, monitoring and updates.
 */
'use strict';

type Action = import('../src/contracts.cjs').Action;
type Progress = import('../src/contracts.cjs').Progress;
type Diagnostic = import('../src/contracts.cjs').Diagnostic;
type Failure = Partial<import('../src/contracts.cjs').Result> & { cancelled?: boolean };
type Info = import('../src/contracts.cjs').Info;
type PortInfo = import('../src/contracts.cjs').ListedPort;
type SerialState = import('../src/contracts.cjs').SerialState;
type UpdateProgress = import('../src/contracts.cjs').UpdateProgress;

/** @brief Require an element from the Flasher document before installing its handlers. */
function $<T extends Element = HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error('В интерфейсе отсутствует элемент ' + selector);
  return element;
}
const api = window.fcplcn;
const fields = {
  profile: $<HTMLSelectElement>('#profile'),
  port: $<HTMLSelectElement>('#port'),
  monitorPort: $<HTMLSelectElement>('#monitor-port'),
  flashBaud: $<HTMLSelectElement>('#flash-baud'),
  bootBaud: $<HTMLSelectElement>('#boot-baud'),
  monitorBaud: $<HTMLSelectElement>('#monitor-baud'),
  ending: $<HTMLSelectElement>('#ending'),
};
const tabs = Array.from(
  document.querySelectorAll<HTMLButtonElement>('[data-tab]'),
  (button) => button.dataset.tab,
);
/** @brief Local UI selections and pending operations synchronized with the Electron host. */
interface State {
  info: Info | null;
  mode: 'binary' | 'source';
  binary: import('../src/contracts.cjs').BinaryInfo | null;
  profiles: Info['profiles'];
  profile: string;
  ports: PortInfo[];
  portsKnown: boolean;
  portIdentity: string;
  portChanged: boolean;
  scanning: boolean;
  pendingRun: Action | null;
  operation: Action | null;
  stopRequested: boolean;
  choosing: boolean;
  serial: SerialState;
  serialPending: { closing: boolean } | null;
  activeTab: string;
  diagnostics: Diagnostic[];
}
const state: State = {
  info: null,
  mode: 'binary',
  binary: null,
  profiles: [],
  profile: '',
  ports: [],
  portsKnown: false,
  portIdentity: '',
  portChanged: false,
  scanning: false,
  pendingRun: null,
  operation: null,
  stopRequested: false,
  choosing: false,
  serial: { connected: false, connecting: false, baud: null, port: null },
  serialPending: null,
  activeTab: 'firmware',
  diagnostics: [],
};

const updater = {
  supported: (['updateCheck', 'updateStart', 'updateCancel', 'onUpdateProgress'] as const).every(
    (name) => typeof api?.[name] === 'function',
  ),
  checking: false,
  currentVersion: '',
  offer: null as { version: string; size: number | null } | null,
  pending: false,
  view: 'offer' as 'offer' | 'checking' | 'current' | 'check-error' | 'install-error' | 'error',
  active: false,
  phase: 'download' as UpdateProgress['phase'],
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
  flash: {
    icon: '#icon-flash',
    aria: 'Запись прошивки на ПЛК',
    start: 'Проверка прошивки',
    success: 'Прошивка записана',
    cancelled: 'Запись остановлена',
    failed: 'Ошибка записи',
    diagnosticTitle: 'Ошибка записи прошивки',
    diagnosticSource: 'Сообщение Flasher',
  },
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

/** @brief Display a status label with its visual severity. */
function setStatus(id: string, level: string, text: string) {
  const element = $(id);
  element.dataset.level = level;
  element.textContent = text;
  element.title = text;
}

/** @brief Extract the operator-facing message from a rejected IPC call. */
function errorText(error: unknown) {
  return String(
    (error && typeof error === 'object' && 'message' in error && error.message) ||
      error ||
      'Неизвестная ошибка',
  ).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
}

/** @brief Format package or image sizes in localized units. */
function formatBytes(bytes?: number | null) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} ${units[unit]}`;
}

/** @brief Determine whether the renderer can present an update without interrupting work. */
function updateIdle() {
  return (
    !busy() &&
    !state.serialPending &&
    !state.serial.connecting &&
    !serialLog.sending &&
    !$<HTMLDialogElement>('#diagnostic-dialog').open
  );
}

/** @brief Update the version button and its availability marker. */
function renderUpdateIndicator() {
  const button = $<HTMLButtonElement>('#update-indicator');
  button.hidden = !updater.supported;
  if (!updater.supported) return;
  const version = updater.currentVersion ? `v${updater.currentVersion}` : 'Проверить версию';
  button.dataset.available = String(Boolean(updater.offer));
  $('#update-indicator-text').textContent = updater.offer
    ? `${version} · Обновление`
    : updater.checking && !updater.currentVersion
      ? 'Проверка…'
      : version;
  const hint = updater.offer
    ? `Доступно обновление до ${updater.offer.version}`
    : updater.checking
      ? 'Проверяю обновления…'
      : 'Проверить обновления';
  button.title = `${version} · ${hint}`;
  button.setAttribute('aria-label', button.title);
  button.disabled =
    updater.checking || !updateIdle() || $<HTMLDialogElement>('#update-dialog').open;
}

/** @brief Reflect release information, progress or failure in the update dialog. */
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
    $('#update-size').textContent = formatBytes(offer.size);
    $('#update-size').title =
      offer.size != null && Number.isFinite(offer.size)
        ? `${offer.size.toLocaleString('ru-RU')} байт`
        : '';
  }

  const checking = view === 'checking';
  const downloading = active && phase === 'download';
  const progress = $<HTMLProgressElement>('#update-progress');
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
    const percent = Math.floor((Math.min(updater.received, updater.total) / updater.total) * 100);
    progress.value = percent;
    $('#update-percent').textContent = `${percent}%`;
  } else {
    progress.removeAttribute('value');
    $('#update-percent').textContent = '';
  }
  $('#update-bytes').hidden = !downloading;
  $('#update-bytes').textContent =
    `${formatBytes(updater.received)} / ${updater.total > 0 ? formatBytes(updater.total) : '—'}`;
  $('#update-bytes').title =
    `${updater.received.toLocaleString('ru-RU')}${updater.total > 0 ? ` / ${updater.total.toLocaleString('ru-RU')}` : ''} байт`;
  $('#update-detail').hidden = !active || !updater.detail;
  $('#update-detail').textContent = updater.detail;

  const error = !active && view.endsWith('error');
  const description = $('#update-description');
  description.dataset.level = error ? 'error' : 'idle';
  description.textContent =
    updater.message ||
    (active
      ? ''
      : view === 'offer'
        ? 'После установки приложение перезапустится.'
        : view === 'current' && updater.currentVersion
          ? `Текущая версия ${updater.currentVersion}.`
          : '');
  description.hidden = !description.textContent;
  const primary = $<HTMLButtonElement>('#update-primary');
  primary.hidden = active || (!offer && view !== 'check-error') || checking;
  primary.disabled = active || checking;
  primary.querySelector('span')!.textContent = error ? 'Повторить' : 'Обновить';
  const secondary = $<HTMLButtonElement>('#update-secondary');
  secondary.hidden = active && !downloading;
  secondary.disabled = updater.cancelRequested;
  secondary.textContent = downloading
    ? updater.cancelRequested
      ? 'Отмена…'
      : 'Отменить'
    : view === 'offer'
      ? 'Позже'
      : 'Закрыть';
  $<HTMLButtonElement>('#update-close').hidden = active;
}

/** @brief Show the pending update offer when other operations permit it. */
function presentUpdate() {
  if (!updater.supported) return;
  const dialog = $<HTMLDialogElement>('#update-dialog');
  if (dialog.open) {
    updater.pending = false;
    renderUpdateDialog();
  } else if (updater.pending && updateIdle()) {
    updater.pending = false;
    renderUpdateDialog();
    dialog.showModal();
  }
}

/** @brief Request the latest release information from the host. */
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
    updater.offer =
      result?.available === true && typeof result.version === 'string' && result.version
        ? {
            version: result.version,
            size:
              result.size != null && Number.isFinite(result.size) && result.size > 0
                ? result.size
                : null,
          }
        : null;
    const interested = !manual || $<HTMLDialogElement>('#update-dialog').open || updater.pending;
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
    if (manual && ($<HTMLDialogElement>('#update-dialog').open || updater.pending)) {
      updater.view = 'check-error';
      updater.message = errorText(error);
      updater.pending = true;
    }
  } finally {
    updater.checking = false;
    updateControls();
  }
}

/** @brief Handle the version button and reuse any pending update details. */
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

/** @brief Refresh the current download or installation stage. */
function updateProgress(progress: UpdateProgress) {
  if (!updater.active || !['download', 'verify', 'install'].includes(progress?.phase)) return;
  if (updater.phase !== 'download' && progress.phase === 'download') return;
  if (updater.phase === 'restart') return;
  updater.phase = progress.phase;
  if ('received' in progress && Number.isFinite(progress.received) && progress.received >= 0)
    updater.received = progress.received;
  if ('total' in progress && Number.isFinite(progress.total) && progress.total > 0)
    updater.total = progress.total;
  updater.detail =
    'detail' in progress && typeof progress.detail === 'string' ? progress.detail : '';
  renderUpdateDialog();
}

/** @brief Start installation after explicit confirmation in the dialog. */
async function beginUpdate() {
  if (!updater.offer || !updateIdle() || updater.checking) return;
  Object.assign(updater, {
    active: true,
    phase: 'download' as UpdateProgress['phase'],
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
    updater.message = result?.cancelled
      ? 'Загрузка отменена.'
      : errorText(result?.error || 'Обновление завершилось с ошибкой.');
  } catch (error) {
    updater.active = false;
    updater.view = 'error';
    updater.message = errorText(error);
  } finally {
    updater.cancelRequested = false;
    updateControls();
  }
}

/** @brief Ask the host to cancel a transfer and refresh the pending controls. */
async function cancelUpdate() {
  if (!updater.active || updater.phase !== 'download' || updater.cancelRequested) return;
  updater.cancelRequested = true;
  renderUpdateDialog();
  try {
    const result = await api.updateCancel();
    if (result === false || result?.ok === false)
      throw new Error((result && result.error) || 'Не удалось отменить загрузку.');
  } catch (error) {
    if (!updater.active) return;
    updater.cancelRequested = false;
    updater.message = errorText(error);
    renderUpdateDialog();
  }
}

/** @brief Close the update prompt without starting installation. */
function dismissUpdate() {
  if (updater.active) {
    if (updater.phase === 'download') void cancelUpdate();
  } else {
    updater.pending = false;
    $<HTMLDialogElement>('#update-dialog').close();
  }
}

/** @brief Select the progress display corresponding to the current operation. */
function showRunPanel(action: Action) {
  state.diagnostics = [];
  $<HTMLButtonElement>('#build-errors').hidden = true;
  $('#compile-title span').textContent = actionLabels[action];
  $('#compile-title use').setAttribute('href', progressLabels[action].icon);
  $<HTMLProgressElement>('#compile-progress').setAttribute(
    'aria-label',
    progressLabels[action].aria,
  );
}

/** @brief Update the firmware operation badge independently of the USB monitor. */
function operationStatus(action: Action, level: string, text: string) {
  $('#build-progress-panel').dataset.level = level;
  setStatus('#compile-status', level, text);
  setStatus('#build-status', level, `${actionLabels[action]} · ${text}`);
}

/** @brief Show the next prerequisite before starting a firmware operation. */
function idleProgress(error = '') {
  const binary = state.mode === 'binary';
  const action = binary ? 'flash' : 'build';
  showRunPanel(action);
  $<HTMLProgressElement>('#compile-progress').value = 0;
  $('#progress-percent').textContent = '0%';
  $('#progress-count').hidden = true;
  if (error) {
    operationStatus(action, 'error', 'Ошибка');
    progressText('Не удалось подготовить прошивку', error);
  } else {
    operationStatus(action, 'idle', 'Ожидание');
  }
}

/** @brief Update the operation title, detail text and progress indicator. */
function progressText(label: string, detail: string, fullDetail = detail) {
  $('#progress-stage').textContent = label;
  $('#progress-detail').textContent = detail;
  $('#progress-detail').title = fullDetail;
  $('#progress-detail').hidden = !detail;
}

/** @brief Shorten long build messages for the limited progress panel width. */
function compactBuildDetail(detail: string) {
  const object = detail.match(/^(.*?)Building (?:CXX|C|ASM) object (.+)$/);
  if (object) {
    const name = object[2]
      .split(/[\\/]/)
      .pop()!
      .replace(/\.(?:obj|o)$/, '');
    return object[1] + name;
  }
  return detail;
}

/** @brief Render progress appropriate to the active build, install or write phase. */
function operationProgress(action: Action, progress: Progress) {
  const { phase, completed, total, label, detail, jobs, retry } = progress;
  const meter = $<HTMLProgressElement>('#compile-progress');
  const determinate =
    typeof completed === 'number' &&
    typeof total === 'number' &&
    Number.isFinite(completed) &&
    completed >= 0 &&
    Number.isFinite(total) &&
    total > 0;
  const stage =
    phase === 'compile' ? 'Компиляция и компоновка' : String(label || actionLabels[action]);
  let mode = '';
  if (
    action === 'build' &&
    phase !== 'package' &&
    jobs !== undefined &&
    Number.isSafeInteger(jobs) &&
    jobs > 0
  ) {
    mode = retry ? 'Повтор в один поток' : `Потоков: ${jobs}`;
  }
  const fullDetail =
    action === 'flash'
      ? [selectedPort()?.path, `${progress.baud || fields.flashBaud.value} бод`]
          .filter(Boolean)
          .join(' · ')
      : String(detail || '');
  let visibleDetail = action === 'build' ? compactBuildDetail(fullDetail) : fullDetail;
  if (action === 'clean' && fullDetail.length > 90) {
    const segments = fullDetail.split(/[\\/]/);
    if (segments.length > 3) visibleDetail = `…/${segments.slice(-3).join('/')}`;
  }
  progressText([stage, mode].filter(Boolean).join(' · '), visibleDetail, fullDetail);
  if (action === 'flash' && progress.percent !== undefined && Number.isFinite(progress.percent)) {
    // The final verification still has to pass when esptool reports the last byte.
    const percent = Math.max(0, Math.min(99, Math.floor(progress.percent)));
    meter.value = percent;
    $('#progress-percent').textContent = `${percent}%`;
    $('#progress-count').hidden = !determinate;
    if (determinate)
      $('#progress-count').textContent = `${formatBytes(completed)} / ${formatBytes(total)}`;
  } else if (determinate) {
    const done = Math.min(completed, total);
    const percent = Math.floor((done / total) * 100);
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

/** @brief Clear old diagnostics and initialize a new operation. */
function resetOperationProgress(action: Action, selection: string) {
  showRunPanel(action);
  operationStatus(action, 'busy', 'Выполняется');
  operationProgress(action, {
    label: progressLabels[action].start,
    detail: action === 'tools' ? '' : selection,
    percent: action === 'flash' && state.mode === 'binary' ? 0 : undefined,
  });
}

/** @brief Display final success, failure or cancellation after process exit. */
function finishOperationProgress(action: Action, level: string, label: string, detail = '') {
  const meter = $<HTMLProgressElement>('#compile-progress');
  if (level === 'ok') {
    meter.value = 100;
    $('#progress-percent').textContent = '100%';
    if (action === 'build' || action === 'flash') $('#progress-count').hidden = true;
  } else if (!meter.hasAttribute('value')) {
    // Stop the indefinite animation when the process has terminated.
    meter.value = 0;
    if (action !== 'tools' && $('#progress-percent').textContent === '…')
      $('#progress-percent').textContent = '—';
  }
  progressText(label, detail);
  operationStatus(
    action,
    level,
    level === 'ok' ? 'Готово' : level === 'warning' ? 'Остановлено' : 'Ошибка',
  );
}

/** @brief Format available source file, line and column details. */
function diagnosticLocation(diagnostic: Diagnostic) {
  return [
    diagnostic.file || '',
    diagnostic.line ? diagnostic.line : '',
    diagnostic.column ? diagnostic.column : '',
  ]
    .filter(Boolean)
    .join(':');
}

/** @brief Combine a diagnostic location with the error message for copying. */
function diagnosticText() {
  return state.diagnostics
    .map((diagnostic) =>
      [diagnosticLocation(diagnostic), diagnostic.message].filter(Boolean).join('\n'),
    )
    .join('\n\n');
}

/** @brief Display the reported errors separately from the full command log. */
function showDiagnostics(action: Action, result: Failure) {
  const diagnostics = Array.isArray(result?.diagnostics) ? result.diagnostics : [];
  state.diagnostics = diagnostics.filter(
    (item) => item && typeof item.message === 'string' && item.message.trim(),
  );
  if (!state.diagnostics.length) {
    state.diagnostics = [{ message: errorText(result?.error || progressLabels[action].failed) }];
  } else if (action === 'tools' && result?.error) {
    // Preserve the installer guidance (including manual sudo steps) even when
    // the backend also extracts a more specific diagnostic from the output.
    const guidance = errorText(result.error);
    if (!state.diagnostics.some(({ message }) => message.includes(guidance)))
      state.diagnostics.push({ message: guidance });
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
      ]
        .filter(Boolean)
        .join(' · ');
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
  $<HTMLButtonElement>('#build-errors').hidden = false;
  const dialog = $<HTMLDialogElement>('#diagnostic-dialog');
  if (action !== 'flash' && !dialog.open) dialog.showModal();
  list.scrollTop = 0;
}

// Keep a bounded, plain-text history for long-running builds.
/** @brief Maintain a bounded output log with optional scroll following. */
function makeLog(id: string, clearButton: string, copyButton: string, autoFollow: () => boolean) {
  const element = $(id);
  const placeholder = element.textContent;
  let content = '';
  let frame: number | null = null;
  let follow = true;
  const limit = 500000;

  /** @brief Apply buffered log changes to the document in one frame. */
  function draw() {
    frame = null;
    element.textContent = content || placeholder;
    if (follow && autoFollow()) element.scrollTop = element.scrollHeight;
    $<HTMLButtonElement>(clearButton).disabled = !content;
    $<HTMLButtonElement>(copyButton).disabled = !content;
  }

  /** @brief Coalesce log redraws until the next animation frame. */
  function schedule() {
    // Collect output while the log is hidden without redrawing the entire build on each line.
    if (id === '#build-log' && state.activeTab !== 'log') return;
    if (frame === null) frame = requestAnimationFrame(draw);
  }

  element.addEventListener('scroll', () => {
    follow = element.scrollHeight - element.scrollTop - element.clientHeight < 28;
  });

  return {
    /** @brief Add a chunk while bounding retained log text. */
    append(text: string) {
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
    /** @brief Empty the displayed log and pending output. */
    clear() {
      content = '';
      follow = true;
      schedule();
    },
    /** @brief Resume scrolling to the latest output. */
    follow() {
      follow = true;
      schedule();
    },
    text: () => content,
  };
}

const buildLog = makeLog('#build-log', '#clear-build', '#copy-build', () => true);
const serialLog = SerialTerminal.attach({
  surface: $('#serial-log'),
  ending: fields.ending,
  autoscroll: $<HTMLInputElement>('#autoscroll'),
  clearButton: $<HTMLButtonElement>('#clear-serial'),
  copyButton: $<HTMLButtonElement>('#copy-serial'),
  write: (text, ending) => api.serialSend(text, ending),
  onError: (error) => serialLog.append(`\n${errorText(error)}\n`),
  onDrain() {
    if (updater.pending) presentUpdate();
    renderUpdateIndicator();
  },
});

/** @brief Check whether another operation currently owns the controls. */
function busy() {
  return Boolean(state.pendingRun || state.operation || state.choosing || updater.active);
}

/** @brief Read the currently selected board profile. */
function selectedProfile() {
  return state.profiles.find((item) => item.id === state.profile);
}

/** @brief Match the selected USB device even if its path has since been reused. */
function selectedPort() {
  const selected = state.ports.find((item) => item.identity === state.portIdentity);
  if (!selected || state.ports.some((item) => item !== selected && item.path === selected.path))
    return undefined;
  return selected;
}

/** @brief Require a manual choice after disconnects or changes in USB metadata. */
function clearPortSelection() {
  state.portIdentity = '';
  state.portChanged = true;
}

/** @brief Show the selected workspace and synchronize tab focus. */
function setTab(tab: string | undefined, keyboard = false) {
  if (!tab || !tabs.includes(tab)) return;
  state.activeTab = tab;
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
    const active = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    $(`#${button.dataset.tab}-panel`).hidden = !active;
    if (keyboard && active) button.focus();
  }
  if (tab === 'log') buildLog.follow();
  if (tab === 'monitor') {
    if ($<HTMLInputElement>('#autoscroll').checked) serialLog.follow();
    serialLog.focus();
  }
}

/** @brief Create a labeled option without interpreting its text as markup. */
function option(value: string, label: string) {
  const item = document.createElement('option');
  item.value = value;
  item.textContent = label;
  return item;
}

/** @brief Format a USB path and available manufacturer information. */
function portLabel(port: PortInfo) {
  return port.description && !port.description.includes(port.path)
    ? `${port.path} · ${port.description}`
    : port.manufacturer
      ? `${port.path} · ${port.manufacturer}`
      : port.path;
}

/** @brief Reconcile detected ports with the current device selection. */
function renderPorts() {
  const port = selectedPort();
  for (const select of [fields.port, fields.monitorPort]) {
    const choices = [];
    if (!port) choices.push(option('', state.ports.length ? 'Выберите порт' : 'Порты не найдены'));
    for (const entry of state.ports) choices.push(option(entry.identity, portLabel(entry)));
    select.replaceChildren(...choices);
    select.value = state.portIdentity;
    select.title = port ? portLabel(port) : '';
  }
  const detail = $('#port-detail');
  detail.textContent = state.portChanged
    ? state.serial.connected
      ? 'USB-порт изменился. Отключите монитор и выберите контроллер заново.'
      : 'USB-порт изменился. Выберите контроллер заново.'
    : state.serial.connected
      ? 'Монитор отключится автоматически при записи'
      : port
        ? [port.manufacturer || port.description, port.serialNumber].filter(Boolean).join(' · ') ||
          'Последовательный порт'
        : state.ports.length
          ? 'Выберите подключённый контроллер'
          : 'Подключите контроллер';
  detail.title = detail.textContent;
}

/** @brief Describe the selected firmware image or board profile. */
function profileDetail() {
  const profile = selectedProfile();
  const detail = $('#profile-detail');
  detail.dataset.ready = String(
    profile?.coldBuildPending === true || profile?.bundleReady === true,
  );
  if (profile?.coldBuildPending === true) {
    detail.textContent = 'Готов к сборке с нуля';
    detail.title =
      profile.bundleReady === true
        ? `Следующая сборка с нуля. Готовый комплект прошивки доступен для записи${profile.bundle ? ` · ${profile.bundle}` : ''}`
        : detail.textContent;
  } else {
    detail.textContent =
      profile?.bundleReady === true
        ? 'Комплект прошивки готов'
        : profile?.id === 'universal'
          ? 'Выбор платы при первом запуске'
          : profile
            ? 'Фиксированный профиль платы'
            : 'Выберите модель платы';
    detail.title = profile?.bundle || detail.textContent;
  }
}

/** @brief Switch between writing a ready image and building from source. */
function setMode(mode?: string) {
  if (busy() || (mode !== 'source' && mode !== 'binary') || mode === state.mode) return;
  state.mode = mode;
  const binary = mode === 'binary';
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }
  $('#binary-row').hidden = !binary;
  $('#profile-row').hidden = $('#source-row').hidden = binary;
  $<HTMLButtonElement>('#clean').hidden = $<HTMLButtonElement>('#build').hidden = binary;
  idleProgress();
  updateControls();
}

/** @brief Explain missing dependencies for the requested flashing mode. */
function showToolRequirements(binary: boolean, flashReady?: boolean, sdkReady?: boolean) {
  const missing = binary ? state.info?.missingBinaryTools : state.info?.missingFlashTools;
  const required = flashReady ? [] : [...(missing ?? ['esptool', 'pyserial'])];
  if (!binary && !sdkReady) required.unshift('ESP-IDF 6.1');
  const missingNode = !binary && state.info?.nodeReady === false;
  const nodeOnly = missingNode && !required.length;
  if (missingNode) required.push('Node.js 24 или новее');
  const warning = $('#tools-warning');
  const prepare = $<HTMLButtonElement>('#prepare-tools');
  const installing = (state.pendingRun || state.operation) === 'tools';
  const needsSetup = required.length > 0;
  const prompt = needsSetup ? 'Установите ' + new Intl.ListFormat('ru').format(required) : '';
  setStatus(
    '#tools-status',
    installing ? 'busy' : needsSetup ? 'warning' : 'ok',
    installing ? 'Установка инструментов' : needsSetup ? 'Нужна установка' : 'Инструменты готовы',
  );
  $('#tools-setup').hidden = binary && !needsSetup;
  warning.hidden = !needsSetup || installing;
  const heading = warning.querySelector('strong')!;
  const note = warning.querySelector('p')!;
  const details = missingNode
    ? 'Для сборки веб-интерфейса ПЛК установите Node.js отдельно и добавьте node в PATH. Затем перезапустите Flasher.'
    : binary && !sdkReady
      ? 'Также установится ESP-IDF 6.1. Нужен интернет.'
      : 'Для установки потребуется интернет.';
  if (heading.textContent !== prompt) heading.textContent = prompt;
  if (note.textContent !== details) note.textContent = details;
  prepare.hidden = nodeOnly;
  prepare.querySelector('span')!.textContent =
    needsSetup && !missingNode ? 'Установить' : 'Подготовить ESP-IDF';
  prepare.title = needsSetup
    ? 'Установить ESP-IDF 6.1, esptool и pyserial'
    : 'Проверить и при необходимости обновить инструменты';
  return prompt;
}

/** @brief Synchronize allowed actions with operation state and prerequisites. */
function updateControls() {
  const active = busy();
  const ready = Boolean(api && state.info);
  const profile = selectedProfile();
  const portAvailable = state.portsKnown && Boolean(selectedPort());
  const connected = state.serial.connected === true;
  const connecting = state.serial.connecting === true;
  const serialLocked = !!state.serialPending || connecting;
  const flashing = state.pendingRun === 'flash' || state.operation === 'flash';
  const binary = state.mode === 'binary';
  const flashReady =
    (binary ? state.info?.binaryReady : undefined) ??
    state.info?.flashReady ??
    state.info?.toolchainReady;
  const sdkReady = state.info?.sdkReady ?? state.info?.toolchainReady;
  const buildReady = sdkReady && state.info?.nodeReady !== false;
  const imageReady = binary ? Boolean(state.binary) : profile && profile.bundleReady !== false;
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-mode]'))
    button.disabled = active;
  $<HTMLButtonElement>('#choose-binary').disabled = !api?.chooseBinary || active;
  $('#binary-note').hidden = !binary || !state.binary || !flashReady;
  const prompt = ready ? showToolRequirements(binary, flashReady, sdkReady) : '';
  if (!ready) $('#tools-setup').hidden = true;
  if (ready && !active && $('#build-progress-panel').dataset.level === 'idle') {
    if (!binary) {
      if (!buildReady) progressText('Подготовка к сборке', prompt);
      else progressText('Готов к сборке', 'Выберите плату и нажмите «Собрать».');
    } else if (!state.binary) {
      progressText('Выберите файл прошивки', 'После выбора Flasher проверит образ для ESP32-S3.');
    } else {
      progressText(
        'Файл проверен',
        !flashReady
          ? 'Перед записью установите недостающие инструменты.'
          : !portAvailable
            ? 'Выберите USB-порт ПЛК.'
            : 'Нажмите «Записать прошивку».',
      );
    }
  }
  fields.profile.disabled = binary || !ready || active;
  fields.flashBaud.disabled = !ready || active;
  fields.port.disabled = !api || active || connected || serialLocked;
  fields.monitorPort.disabled = !api || active || connected || serialLocked;
  fields.bootBaud.disabled = active || connected || serialLocked || !api;
  fields.monitorBaud.disabled = fields.bootBaud.disabled;
  $<HTMLButtonElement>('#refresh-ports').disabled = !api || active || state.scanning;
  $<HTMLButtonElement>('#refresh-monitor').disabled =
    $<HTMLButtonElement>('#refresh-ports').disabled;
  $<HTMLButtonElement>('#choose-source').disabled = !api || active;
  $<HTMLButtonElement>('#prepare-tools').disabled = !ready || active;
  $<HTMLButtonElement>('#clean').disabled = binary || !ready || active || !profile;
  $<HTMLButtonElement>('#build').disabled = binary || !ready || active || !buildReady || !profile;
  $<HTMLButtonElement>('#flash').disabled =
    !ready || active || serialLocked || !flashReady || !portAvailable || !imageReady;
  $<HTMLButtonElement>('#flash').title = !imageReady
    ? binary
      ? 'Выберите файл .bin'
      : 'Сначала соберите прошивку'
    : !flashReady
      ? prompt
      : !portAvailable
        ? 'Выберите USB-порт'
        : connected
          ? 'Отключить монитор и записать прошивку'
          : 'Записать выбранную прошивку';
  const action = state.pendingRun || state.operation;
  $<HTMLButtonElement>('#stop').hidden = !action || action === 'clean';
  $<HTMLButtonElement>('#stop').disabled = state.stopRequested || action === 'clean';

  const connect = $<HTMLButtonElement>('#connect');
  connect.classList.toggle('disconnect', connected || connecting);
  connect.querySelector('span')!.textContent = connecting
    ? 'Отменить'
    : connected
      ? 'Отключить'
      : 'Подключить';
  connect.disabled =
    !api ||
    (connecting
      ? !!state.serialPending?.closing
      : !!state.serialPending || active || (!connected && !portAvailable));
  fields.ending.disabled = !api || !connected || serialLocked || flashing || updater.active;
  serialLog.setWritable(!fields.ending.disabled, state.activeTab === 'monitor');
  $('#monitor-dot').hidden = !connected;
  profileDetail();
  presentUpdate();
  renderUpdateIndicator();
}

/** @brief Apply host capabilities and restore a valid profile selection. */
function applyInfo(info: Info) {
  state.info = info;
  state.profiles = Array.isArray(info.profiles) ? info.profiles : [];
  if (!selectedProfile())
    state.profile =
      state.profiles.find(({ id }) => id === 'universal')?.id || state.profiles[0]?.id || '';
  fields.profile.replaceChildren(
    ...state.profiles.map((profile) => option(profile.id, profile.name)),
  );
  fields.profile.value = state.profile;
  $('#source').textContent = info.source || 'Папка не выбрана';
  $('#source').title = info.source || '';
  const product = `${info.product?.name || 'FCPLCn'} Flasher`;
  $('#product-name').textContent = product;
  $('#product-name').title = info.product?.fullName || product;
  document.title = product;
  $('#platform span').textContent =
    info.platform === 'darwin'
      ? 'На этом Mac'
      : info.platform === 'linux'
        ? 'На этом Linux'
        : info.platform === 'win32'
          ? 'На Windows'
          : 'Локально';
  updateControls();
}

let infoRequest = 0;
/** @brief Ignore stale tool checks that finish after a project switch or a newer refresh. */
async function loadInfo() {
  const request = ++infoRequest;
  try {
    const info = await api.info();
    if (request === infoRequest) applyInfo(info);
  } catch (error) {
    if (request !== infoRequest) return;
    state.info = null;
    setStatus('#tools-status', 'error', 'Инструменты недоступны');
    const message = errorText(error);
    $('#tools-status').title = message;
    if (!$<HTMLDialogElement>('#diagnostic-dialog').open) {
      idleProgress(message);
    }
    buildLog.append(`\n${message}\n`);
    updateControls();
  }
}

/** @brief Request a new snapshot of connected serial devices. */
async function refreshPorts() {
  if (!api || state.scanning || busy() || state.serial.connecting) return;
  state.scanning = true;
  updateControls();
  try {
    const listed = await api.ports();
    if (busy() || state.serial.connecting) return;
    const ports = Array.isArray(listed)
      ? listed.filter((port) => typeof port.path === 'string' && port.identity)
      : [];
    const signature = (entries: PortInfo[]) =>
      JSON.stringify(
        entries.map(({ identity, manufacturer, description }) => [
          identity,
          manufacturer,
          description,
        ]),
      );
    // Keep an open select dropdown intact when the periodic USB scan reports the same devices.
    if (!state.portsKnown || signature(ports) !== signature(state.ports)) {
      state.ports = ports;
      if (state.portIdentity && !selectedPort()) clearPortSelection();
      if (!state.portIdentity && !state.portChanged && ports.length === 1)
        state.portIdentity = ports[0].identity;
      renderPorts();
    }
    state.portsKnown = true;
  } catch (error) {
    state.portsKnown = false;
    const message = errorText(error);
    $('#port-detail').textContent = message;
    $('#port-detail').title = message;
    if (!state.serial.connected && !state.serial.connecting)
      setStatus('#serial-status', 'error', message);
  } finally {
    state.scanning = false;
    updateControls();
  }
}

/** @brief Discard the selected image metadata and its identifier. */
function clearBinary() {
  state.binary = null;
  const name = $('#binary-name');
  const detail = $('#binary-detail');
  name.textContent = 'Файл прошивки';
  name.title = detail.title = '';
  detail.dataset.level = 'error';
  detail.textContent = 'Выберите файл .bin заново';
}

/** @brief Request validation of a local image before enabling a flash. */
async function chooseBinary() {
  if (busy() || !api?.chooseBinary) return;
  state.choosing = true;
  updateControls();
  const name = $('#binary-name');
  const detail = $('#binary-detail');
  const note = $('#binary-note');
  try {
    const file = await api.chooseBinary();
    if (!file) return;
    state.binary = file;
    const app = file.kind === 'app';
    const type = app ? 'Только приложение' : 'Полный образ';
    name.textContent = name.title = file.name;
    detail.dataset.level = 'ok';
    detail.textContent = [type, file.version, formatBytes(file.size), 'ESP32-S3']
      .filter(Boolean)
      .join(' · ');
    detail.title = 'SHA-256 · ' + file.sha256;
    note.dataset.app = String(app);
    note.textContent = app
      ? 'Только для ПЛК с загрузчиком и штатной разметкой FCPLCn. После записи запустится OTA0.'
      : 'Перед записью убедитесь, что прошивка подходит вашей плате.';
    idleProgress();
    await loadInfo();
    buildLog.append(`\n${file.name} · ${detail.textContent}\nSHA-256 · ${file.sha256}\n`);
    buildLog.follow();
  } catch (error) {
    clearBinary();
    idleProgress(errorText(error));
    buildLog.append(`\n${errorText(error)}\n`);
    buildLog.follow();
  } finally {
    state.choosing = false;
    updateControls();
  }
}

/** @brief Select a different firmware project using the native directory chooser. */
async function chooseSource() {
  if (busy() || !api?.chooseSource) return;
  state.choosing = true;
  updateControls();
  try {
    const info = await api.chooseSource();
    if (info) {
      ++infoRequest;
      applyInfo(info);
      idleProgress();
    }
  } catch (error) {
    idleProgress(errorText(error));
    buildLog.append(`\n${errorText(error)}\n`);
  } finally {
    state.choosing = false;
    updateControls();
  }
}

/** @brief Start a firmware action with the selected source or binary identity. */
async function run(action: Action) {
  if (!api || busy()) return;
  const binary = state.mode === 'binary' && action === 'flash';
  if (binary && !state.binary) return;
  const port = selectedPort();
  if (action === 'flash' && (!port || !state.portsKnown)) return;
  state.pendingRun = action;
  state.stopRequested = false;
  const profile = selectedProfile();
  const options =
    binary && state.binary
      ? { binaryId: state.binary.sha256 }
      : {
          profile: profile?.id,
          source: state.info?.source,
          ...(action === 'flash' ? { bundleSha256: profile?.bundleSha256 } : {}),
        };
  if (action !== 'clean') {
    Object.assign(options, {
      port: port?.path,
      portIdentity: action === 'flash' ? port?.identity : undefined,
      baud: Number(fields.flashBaud.value),
      monitorBaud: Number(fields.bootBaud.value),
    });
  }
  const selection = binary && state.binary ? state.binary.name : profile?.name || '';
  resetOperationProgress(action, selection);
  const title = [
    actionLabels[action],
    action === 'tools' ? '' : selection,
    action === 'flash' ? port?.path : '',
  ];
  buildLog.append(`\n— ${title.filter(Boolean).join(' · ')} —\n`);
  buildLog.follow();
  updateControls();
  try {
    const result = await api.run(action, options);
    if (!result?.ok) {
      if (result?.binaryInvalid) clearBinary();
      if (result?.portInvalid) {
        clearPortSelection();
        renderPorts();
      }
      failRun(action, result);
    } else {
      const labels = progressLabels[action];
      finishOperationProgress(
        action,
        'ok',
        labels.success,
        ('detail' in labels && labels.detail) || selection,
      );
      if (result.monitorError) operationStatus(action, 'warning', 'Записано, монитор недоступен');
      buildLog.append(`\n${labels.success}.\n`);
    }
  } catch (error) {
    const failure = error as Failure | null;
    failRun(action, {
      error: errorText(error),
      diagnostics: failure?.diagnostics,
      code: failure?.code,
    });
  } finally {
    state.pendingRun = null;
    state.operation = null;
    state.stopRequested = false;
    updateControls();
    await Promise.all([loadInfo(), refreshPorts()]);
  }
}

/** @brief Reset controls and report an operation that failed to start. */
function failRun(action: Action, result: Failure) {
  const cancelled = state.stopRequested || result?.code === 130 || result?.cancelled === true;
  const message = errorText(
    result?.error || (cancelled ? 'Операция прервана' : 'Операция завершилась с ошибкой'),
  );
  if (cancelled) {
    finishOperationProgress(action, 'warning', progressLabels[action].cancelled);
  } else {
    const detail =
      action === 'flash' ? message : 'Сведения об ошибках доступны в окне диагностики.';
    finishOperationProgress(action, 'error', progressLabels[action].failed, detail);
    showDiagnostics(action, result);
  }
  buildLog.append(`\n${message}\n`);
}

/** @brief Request cancellation without releasing controls before the host responds. */
async function stopOperation() {
  if (!api || state.stopRequested) return;
  const action = state.pendingRun || state.operation;
  if (!action || action === 'clean') return;
  state.stopRequested = true;
  operationStatus(action, 'busy', 'Остановка…');
  updateControls();
  try {
    await api.stop();
  } catch (error) {
    state.stopRequested = false;
    progressText('Не удалось остановить операцию', errorText(error));
    buildLog.append(`\n${errorText(error)}\n`);
    updateControls();
  }
}

/** @brief Update terminal input and connection status for the current session. */
function serialState(next: SerialState) {
  state.serial = next;
  if (next.connected && next.port) {
    if (next.port !== selectedPort()?.path) clearPortSelection();
    if (next.baud != null) syncBaud(String(next.baud));
  }
  renderPorts();
  if (next.error) {
    setStatus('#serial-status', 'error', 'Ошибка подключения');
    $('#serial-status').title = next.error;
    serialLog.append(`\n${next.error}\n`);
  } else if (next.connecting) {
    setStatus('#serial-status', 'busy', 'Подключение…');
  } else if (next.connected) {
    setStatus('#serial-status', 'ok', `На связи · ${next.baud || fields.monitorBaud.value}`);
  } else {
    setStatus('#serial-status', 'idle', 'Отключён');
  }
  updateControls();
}

/** @brief Connect or close the monitor using the selected USB port. */
async function toggleConnection() {
  if (!api || (state.serialPending && (!state.serial.connecting || state.serialPending.closing)))
    return;
  const request = { closing: state.serial.connected || state.serial.connecting };
  state.serialPending = request;
  updateControls();
  try {
    if (request.closing) await api.serialClose();
    else {
      setStatus('#serial-status', 'busy', 'Подключение…');
      const port = selectedPort();
      if (!port) throw new Error('Выберите USB-порт ПЛК.');
      await api.serialOpen(port.path, Number(fields.monitorBaud.value), port.identity);
    }
  } catch (error) {
    // A cancelled open can reject after the close or even after the next connection.
    if (state.serialPending !== request) return;
    const message = errorText(error);
    setStatus('#serial-status', 'error', 'Ошибка подключения');
    $('#serial-status').title = message;
    serialLog.append(`\n${message}\n`);
    await refreshPorts();
  } finally {
    if (state.serialPending === request) {
      state.serialPending = null;
      updateControls();
    }
  }
}

/** @brief Keep the shared monitor speed selectors in sync. */
function syncBaud(value: string) {
  if (![...fields.monitorBaud.options].some((item) => item.value === value)) {
    for (const select of [fields.monitorBaud, fields.bootBaud]) select.append(option(value, value));
  }
  fields.bootBaud.value = fields.monitorBaud.value = value;
}

/** @brief Copy the current transcript through the isolated preload bridge. */
async function copyLog(log: { text(): string }, button: EventTarget | null) {
  if (!(button instanceof HTMLButtonElement) || !api || !log.text()) return;
  const use = button.querySelector('use')!;
  try {
    await api.copy(log.text());
    use.setAttribute('href', '#icon-check');
    button.title = 'Скопировано';
    setTimeout(() => {
      use.setAttribute('href', '#icon-copy');
      button.title = button.getAttribute('aria-label') || '';
    }, 1400);
  } catch (error) {
    button.title = errorText(error);
  }
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
  button.addEventListener('click', () => {
    setTab(button.dataset.tab);
    void refreshPorts();
  });
  button.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    const next = (tabs.indexOf(state.activeTab) + step + tabs.length) % tabs.length;
    setTab(event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[next], true);
  });
}
fields.profile.addEventListener('change', () => {
  state.profile = fields.profile.value;
  updateControls();
});
for (const field of [fields.port, fields.monitorPort]) {
  field.addEventListener('change', () => {
    state.portIdentity = field.value;
    state.portChanged = false;
    if (state.portIdentity && !selectedPort()) clearPortSelection();
    renderPorts();
    updateControls();
  });
}
for (const field of [fields.bootBaud, fields.monitorBaud])
  field.addEventListener('change', () => syncBaud(field.value));
for (const id of ['#refresh-ports', '#refresh-monitor'])
  $(id).addEventListener('click', refreshPorts);
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
  button.addEventListener('click', () => setMode(button.dataset.mode));
}
$<HTMLButtonElement>('#choose-binary').addEventListener('click', chooseBinary);
$<HTMLButtonElement>('#choose-source').addEventListener('click', chooseSource);
$<HTMLButtonElement>('#prepare-tools').addEventListener('click', () => run('tools'));
$<HTMLButtonElement>('#clean').addEventListener('click', () => run('clean'));
$<HTMLButtonElement>('#build').addEventListener('click', () => run('build'));
$<HTMLButtonElement>('#flash').addEventListener('click', () => run('flash'));
$<HTMLButtonElement>('#stop').addEventListener('click', stopOperation);
$<HTMLButtonElement>('#connect').addEventListener('click', toggleConnection);
$<HTMLInputElement>('#autoscroll').addEventListener('change', () => {
  if ($<HTMLInputElement>('#autoscroll').checked) serialLog.follow();
});
$<HTMLButtonElement>('#clear-build').addEventListener('click', buildLog.clear);
$<HTMLButtonElement>('#clear-serial').addEventListener('click', serialLog.clear);
$<HTMLButtonElement>('#copy-build').addEventListener('click', (event) =>
  copyLog(buildLog, event.currentTarget),
);
$<HTMLButtonElement>('#copy-serial').addEventListener('click', (event) =>
  copyLog(serialLog, event.currentTarget),
);
$<HTMLButtonElement>('#build-errors').addEventListener('click', () => {
  if (state.diagnostics.length && !$<HTMLDialogElement>('#diagnostic-dialog').open)
    $<HTMLDialogElement>('#diagnostic-dialog').showModal();
});
$<HTMLButtonElement>('#close-diagnostics').addEventListener('click', () =>
  $<HTMLDialogElement>('#diagnostic-dialog').close(),
);
$<HTMLButtonElement>('#dismiss-diagnostics').addEventListener('click', () =>
  $<HTMLDialogElement>('#diagnostic-dialog').close(),
);
$<HTMLDialogElement>('#diagnostic-dialog').addEventListener('close', () => {
  $<HTMLButtonElement>('#build-errors').focus();
  updateControls();
});
$<HTMLButtonElement>('#update-indicator').addEventListener('click', requestUpdate);
$<HTMLButtonElement>('#update-primary').addEventListener('click', () => {
  if (updater.view === 'check-error') void checkUpdate(true);
  else void beginUpdate();
});
$<HTMLButtonElement>('#update-secondary').addEventListener('click', dismissUpdate);
$<HTMLButtonElement>('#update-close').addEventListener('click', dismissUpdate);
$<HTMLDialogElement>('#update-dialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  dismissUpdate();
});
$<HTMLDialogElement>('#update-dialog').addEventListener('close', () => {
  updater.pending = false;
  updateControls();
  $<HTMLButtonElement>('#update-indicator').focus();
});
$<HTMLButtonElement>('#copy-diagnostics').addEventListener('click', (event) =>
  copyLog({ text: diagnosticText }, event.currentTarget),
);

if (api) {
  $<HTMLButtonElement>('#choose-source').hidden = !api.chooseSource;
  api.onOutput(buildLog.append);
  api.onProgress?.((progress) => {
    const action = state.pendingRun || state.operation;
    if (action && !state.stopRequested) operationProgress(action, progress);
  });
  api.onOperation(({ action, running }) => {
    state.operation = running ? action : null;
    if (running) operationStatus(action, 'busy', 'Выполняется');
    updateControls();
  });
  api.onSerialData(serialLog.append);
  api.onSerialState(serialState);
  api.onFlashed(({ port, monitorBaud }) => {
    finishOperationProgress('flash', 'ok', progressLabels.flash.success, port);
    syncBaud(String(monitorBaud));
    renderPorts();
    serialLog.append('\n— Прошивка записана · 100%. Ожидание запуска ПЛК —\n');
    setStatus('#serial-status', 'busy', 'Подключение после прошивки…');
    if (state.activeTab !== 'log') setTab('monitor');
    updateControls();
  });
  updateControls();
  void loadInfo()
    .then(() => {
      if (state.info) return api.rendererReady?.();
    })
    .catch((error) => console.error(error));
  void refreshPorts();
  setInterval(refreshPorts, 2200);
  if (updater.supported) {
    api.onUpdateProgress(updateProgress);
    void checkUpdate();
  }
} else {
  updateControls();
  setStatus('#tools-status', 'error', 'Приложение недоступно');
  finishOperationProgress(
    'flash',
    'error',
    'Приложение недоступно',
    'Запустите FCPLCn Flasher через отдельное приложение.',
  );
}
