import { mountCameras } from './generated/cameras.js';

const api = window.homeCloud;
const target = document.getElementById('monitor');
const toast = document.getElementById('toast');
let dismiss;
function notify(message, failed = false) {
  clearTimeout(dismiss);
  toast.textContent = message;
  toast.classList.toggle('failed', failed);
  toast.hidden = false;
  dismiss = setTimeout(() => (toast.hidden = true), 4200);
}

async function start() {
  const monitor = await api.monitorContext();
  const home = monitor.homes.find((item) => item.id === monitor.homeId);
  if (!home) throw new Error('Нет доступа к дому.');
  document.title =
    api.product.name +
    ' Home · ' +
    (monitor.cameraId ? 'Тревога · ' + home.name : 'Монитор ' + monitor.screenId);
  target.replaceChildren();
  const release = mountCameras(target, {
    home,
    monitor,
    api,
    notify,
    expired: () => window.close(),
    status: () => {},
  });
  // Keep the frame alive while each HLS viewer releases its own grant.
  const closing = async () => {
    window.removeEventListener('pagehide', release);
    await release();
    window.close();
  };
  window.addEventListener('pagehide', release, { once: true });
  api.onMonitorClose(closing);
}

start().catch((error) => {
  target.textContent = error.message || 'Не удалось открыть монитор.';
});
