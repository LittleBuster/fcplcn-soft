/**
 * @file panels-plc.ts
 * @brief Home integration of firmware configuration panels.
 */
/** Local PLC editor. esbuild binds its JSON transport to the containing panel's scoped adapter. */
import '../../firmware/web/style.css';
import '../../hub/web/plc-embedded/hub-embedded.css';
import './panels-plc.css';
import '../renderer/dialogs.css';
import { confirmAction, styleValidation } from './confirmation';
import { serviceUI } from '../../firmware/web/app.ts';
import { watchActionNotices } from '../../firmware/web/modules/notices.ts';
import { addGroups } from './plc-groups';
import { setupNetwork } from './plc-network';
import { setupHardware } from './plc-hardware';
import { setupModulePages } from './plc-module-pages';
import { setupItems } from './plc-items';
import type { ZoneCameraApi } from './plc-zone-camera';

declare global {
  interface Window {
    panelNotice(notice: { tone: 'success' | 'warning' | 'error'; text: string } | null): void;
    panelRetry(): void;
    panelFirmware(): void;
    panelBackup(): Promise<string>;
    panelZoneCameras?: ZoneCameraApi;
    panelItem?: { kind: string; id: string };
    panelItemClose(saved: boolean): void;
    panelItemBusy(busy: boolean): void;
  }
}

window.fcplcnConfirm = confirmAction;
/** @brief Present field errors in the application theme. */
styleValidation(document);
const login = document.getElementById('login-view')!;
login.querySelector('h2')!.textContent = 'Подключение к PLC';
login.querySelector('.muted')!.textContent = 'Настройки загружаются через хаб выбранного дома.';
const form = document.getElementById('login-form')!;
form.querySelector('button')!.textContent = 'Повторить подключение';
form.addEventListener(
  'submit',
  (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    window.panelRetry();
  },
  true,
);

const byId = (id: string) => document.getElementById(id)!;

/** @brief Initialize controller module groups. */
function setupControllerGroups() {
  const heating = byId('heating-form');
  const tabs = addGroups(heating, 'heating', 'Настройки отопления', [
    ['boiler', 'Котёл', heating.querySelector('.heating-boiler-output')!],
    ['pump', 'Насос', byId('heating-pump-visual').closest('article')!],
    ['protection', 'Защита котла', byId('heating-protection')],
    ['delay', 'Приводы', heating.querySelector('.heating-delay')!],
    ['floor', 'Тёплый пол', byId('heating-floor-title').closest('section')!],
    ['air', 'Воздух', byId('heating-air-title').closest('section')!],
  ]);
  tabs.append(byId('heating-reload'));
  const security = byId('security-form');
  byId('security-view').querySelector('.module-control')!.before(byId('security-arm-visual'));
  const securityTabs = addGroups(security, 'security', 'Настройки охраны', [
    ['general', 'Параметры охраны', security.querySelector('.security-common')!],
    [
      'sensors',
      'Датчики',
      security.querySelector('.sockets-toolbar')!,
      byId('security-empty'),
      byId('security-items'),
    ],
    ['keys', 'Ключи iButton', security.querySelector('.security-keys')!],
  ]);
  securityTabs.append(byId('security-reload'));
}

/** Reflow the firmware's controls without replacing their values, focus or event handlers. */
function layoutCard(card: HTMLElement) {
  const preview = document.createElement('div');
  preview.className = 'module-preview';
  const fields = document.createElement('div');
  fields.className = 'module-fields';
  card.prepend(preview, fields);
  for (const child of Array.from(card.children)) {
    if (child === preview || child === fields) continue;
    if (
      child.matches(
        '.controller-visual, .socket-live, .leak-card-status, .leak-actions, .power-status, .thermostat-status, .thermostat-enabled-hint',
      )
    ) {
      preview.moveBefore(child, null);
    } else {
      fields.moveBefore(child, null);
    }
  }
  for (const label of fields.querySelectorAll(
    ':scope > label[for], [data-meteo-cpu] > label[for], [data-meteo-modbus] > label[for]',
  )) {
    const control = label.nextElementSibling;
    if (!control || control.id !== label.getAttribute('for')) continue;
    const field = document.createElement('div');
    field.className = 'module-field';
    label.before(field);
    field.moveBefore(label, null);
    field.moveBefore(control, null);
  }
}

/** @brief Bind controller editing forms. */
function setupModuleForms() {
  setupItems(serviceUI, layoutCard);
  for (const heading of document.querySelectorAll('#panel-controllers .socket-page-heading')) {
    const hints = heading.parentElement!.querySelectorAll(
      ':scope > p.hint, .tank-toolbar-heading > .hint',
    );
    if (!hints.length) continue;
    const help = document.createElement('aside');
    help.className = 'module-help';
    help.popover = 'auto';
    help.append(...hints);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'text-button';
    open.textContent = 'Как работает';
    open.popoverTargetElement = help;
    heading.querySelector('h2')!.after(open, help);
  }
}

/** @brief Connect the PLC system preferences section. */
function setupSystem() {
  // The standalone uploader cannot access this PLC directly. Always use Home's cloud job.
  const uploader = document.querySelector<HTMLElement>('.firmware-card')!;
  uploader.hidden = true;
  const firmware = document.createElement('section');
  firmware.className = 'card';
  const heading = document.createElement('h2');
  heading.className = 'icon-heading';
  heading.append(...Array.from(byId('firmware-title').childNodes, (node) => node.cloneNode(true)));
  const message = document.createElement('p');
  message.className = 'muted';
  message.textContent =
    'Загрузите файл прошивки через облако. После проверки ПЛК перезагрузится с сохранёнными настройками.';
  const update = document.createElement('button');
  update.type = 'button';
  update.className = 'button primary';
  update.id = 'desktop-firmware';
  update.textContent = 'Обновить прошивку';
  update.addEventListener('click', () => window.panelFirmware());
  firmware.append(heading, message, update);
  uploader.after(firmware);
  byId('reboot').textContent = 'Перезагрузить ПЛК';

  const card = (id: string) => byId(id).closest('.card')!;
  addGroups(byId('panel-system'), 'system', 'Разделы системы', [
    ['status', 'Состояние', card('system-status-title'), firmware, card('reboot')],
    ['time', 'Время', byId('system-form'), byId('manual-time-form')],
    ['board', 'Плата и экран', byId('hardware-form'), byId('display-form')],
    ['config', 'Конфигурация', byId('config-storage-panel'), card('config-backup-title')],
    ['reset', 'Сброс', card('factory-reset')],
  ]);

  // A scoped main-process export keeps the complete private backup out of the renderer.
  const save = byId('config-backup-download') as HTMLButtonElement;
  save.textContent = 'Сохранить конфигурацию в «Загрузки»';
  save.addEventListener(
    'click',
    async (event) => {
      event.stopImmediatePropagation();
      if (save.getAttribute('aria-busy') === 'true') return;
      save.setAttribute('aria-busy', 'true');
      save.disabled = true;
      try {
        const file = await window.panelBackup();
        window.panelNotice({ tone: 'success', text: 'Сохранено в загрузках · ' + file });
      } catch (error) {
        window.panelNotice({
          tone: 'error',
          text: error instanceof Error ? error.message : 'Не удалось сохранить конфигурацию.',
        });
      } finally {
        save.setAttribute('aria-busy', 'false');
        save.disabled = false;
      }
    },
    true,
  );
}

// Keep the original tabs and their keyboard handlers. Open modules unless the user came
// directly to a particular rule (e.g. irrigation). No form is remounted on tab changes.
document
  .querySelector('.tabs')!
  .prepend(byId('tab-controllers'), byId('tab-hardware'), byId('tab-system'));
byId('tab-hardware').textContent = 'Оборудование';
document.querySelector('.toolbar')!.prepend(byId('header-actions'));
byId('reload-config').before(byId('footer-revision'));
const app = byId('app-view');
const startEditor = new MutationObserver(() => {
  if (app.hidden) return;
  startEditor.disconnect();
  if (byId('panel-controllers').hidden) byId('tab-controllers').click();
});
startEditor.observe(app, { attributes: true, attributeFilter: ['hidden'] });

/** @brief Connect the PLC system preferences section. */
setupSystem();
/** @brief Initialize both PLC network interfaces. */
setupNetwork();
/** @brief Initialize controller module groups. */
setupControllerGroups();
/** @brief Bind controller editing forms. */
setupModuleForms();
/** @brief Bind the hardware diagnostics page. */
setupHardware();
/** @brief Connect module pages and the shared navigation controls. */
setupModulePages();
const stop = watchActionNotices(window.panelNotice);
window.addEventListener(
  'pagehide',
  () => {
    startEditor.disconnect();
    stop();
  },
  { once: true },
);
