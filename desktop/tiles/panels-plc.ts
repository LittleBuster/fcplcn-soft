/** Local PLC editor. esbuild binds its JSON transport to the containing panel's scoped adapter. */
import '../../firmware/web/style.css';
import '../../hub/web/plc-embedded/hub-embedded.css';
import '../../firmware/web/app.js';
import { watchActionNotices } from '../../firmware/web/modules/notices.js';

declare global {
  interface Window {
    panelNotice(notice: { tone: string; text: string } | null): void;
    panelRetry(): void;
  }
}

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

// Firmware uploads use the cloud's single, verified upload in the separate Firmware tab.
document.querySelector<HTMLElement>('.firmware-card')!.hidden = true;
const stop = watchActionNotices(window.panelNotice);
window.addEventListener('pagehide', stop, { once: true });
