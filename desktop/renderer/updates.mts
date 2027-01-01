/**
 * @file updates.mts
 * @brief Update checks and installation progress.
 */
import type { WireObject } from '../model.js';
import { icon } from './icons.mjs';
import { esc } from './views.mjs';

/** @brief Connect the update dialog to native download and install events. */
export function initUpdates(cloudBusy: () => boolean) {
  const client = window.homeCloud;
  const dialog = document.querySelector<HTMLDialogElement>('#updates')!;
  const label = esc(client.product.name) + ' Home · ' + esc(client.config.version);
  let checking;
  let transfer = false;
  let cancelable = false;
  let pending: WireObject | null | undefined;
  let deferred: ReturnType<typeof setTimeout> | undefined;
  let version: string | undefined;

  function display(title: string, body: string, buttons = '') {
    dialog.innerHTML = `<h2 id="update-title">${title}</h2><small>${label}</small>
      <section aria-live="polite">${body}</section><div class="actions">${buttons}</div>`;
    if (!dialog.open) dialog.showModal();
  }
  const close = '<button data-update="close">Закрыть</button>';
  function failed(message: string) {
    display(
      'Обновления',
      `<p role="alert">${esc(message)}</p>`,
      close + '<button data-update="check" class="primary">Повторить</button>',
    );
  }

  function showResult(info: WireObject) {
    if (info.error) return failed(info.error);
    if (!info.supported)
      return display(
        'Обновления',
        '<p>Обновление доступно в сборке для macOS, AppImage для Linux и переносимой версии для Windows.</p>',
        close,
      );
    if (!info.available)
      return display(
        'Обновления',
        `<p class="up-to-date">${icon('check', 20)} Установлена последняя версия</p>`,
        close,
      );
    const size = info.size > 0 ? ' · ' + Math.ceil(info.size / 1048576) + ' МБ' : '';
    version = info.version;
    display(
      'Доступно обновление',
      `<p>Версия <strong>${esc(info.version)}</strong>${size}</p>
       <p>После установки приложение перезапустится.</p>`,
      '<button data-update="close">Позже</button><button data-update="install" class="primary">Обновить</button>',
    );
  }
  function offerWhenIdle() {
    clearTimeout(deferred);
    if (!pending) return;
    if (
      document.hidden ||
      document.querySelector<HTMLDialogElement>('dialog[open]')! ||
      cloudBusy()
    ) {
      deferred = setTimeout(offerWhenIdle, 1000);
      return;
    }
    showResult(pending);
    pending = null;
  }

  async function check(automatic = false) {
    if (transfer) return;
    pending = null;
    if (!automatic)
      display('Обновления', '<p>Проверяем новые версии…</p><progress></progress>', close);
    const run = (checking ??= client
      .checkUpdate()
      .catch((error: WireObject) => ({ error: error.message })));
    const info = await run;
    if (checking === run) checking = null;
    if (!automatic) {
      if (dialog.open) showResult(info);
    } else if (!dialog.open && (info.available || info.installError)) {
      pending = info;
      offerWhenIdle();
    }
  }

  client.onUpdateProgress(({ phase, received, total, detail }) => {
    if (!transfer || !dialog.open) return;
    const bar = dialog.querySelector<HTMLProgressElement>('progress')!;
    const text = dialog.querySelector<HTMLElement>('output')!;
    const title = dialog.querySelector<HTMLElement>('p')!;
    title.textContent =
      detail ||
      (phase === 'download'
        ? 'Скачиваем обновление…'
        : phase === 'verify'
          ? 'Проверяем загрузку…'
          : 'Устанавливаем обновление…');
    if (phase !== 'download') {
      cancelable = false;
      dialog.querySelector<HTMLElement>('.actions')!.hidden = true;
    }
    if (phase === 'download' && total > 0 && Number.isFinite(received)) {
      bar.value = Math.max(0, Math.min(1, received / total));
      text.textContent = Math.floor(bar.value * 100) + '%';
    } else {
      bar.removeAttribute('value');
      text.textContent = '';
    }
  });

  async function install() {
    if (transfer || cloudBusy())
      return failed('Дождитесь завершения операции с облаком и повторите.');
    transfer = cancelable = true;
    display(
      'Обновления',
      '<p>Скачиваем обновление…</p><div class="row"><progress></progress><output></output></div>',
      '<button data-update="cancel">Отменить</button>',
    );
    const result = await client
      .startUpdate(version!)
      .catch((error: WireObject) => ({ ok: false, cancelled: false, error: error.message }));
    if (result?.ok !== false) return; // The validated helper now owns the restart.
    transfer = cancelable = false;
    if (result.cancelled) dialog.close();
    else failed(result.error || 'Не удалось установить обновление.');
  }
  async function cancel() {
    if (!cancelable) return;
    cancelable = false;
    dialog.querySelector<HTMLButtonElement>('button')!.disabled = true;
    try {
      await client.cancelUpdate();
    } catch {
      // The original startUpdate call reports the final outcome.
    }
  }
  dialog.addEventListener('cancel', (event) => {
    if (transfer) {
      event.preventDefault();
      void cancel();
    }
  });
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('button')!;
    if (!button || button.disabled) return;
    if (button.dataset.action === 'check-update') return void check();
    if (!dialog.contains(button)) return;
    switch (button.dataset.update) {
      case 'close':
        return dialog.close();
      case 'check':
        return void check();
      case 'install':
        return void install();
      case 'cancel':
        return void cancel();
    }
  });
  // Only an initialized, interactive renderer can confirm that a new build started.
  client
    .ready()
    .then(() => {
      if (client.config.packaged) void check(true);
    })
    .catch((error: WireObject) => failed(error.message));
}
