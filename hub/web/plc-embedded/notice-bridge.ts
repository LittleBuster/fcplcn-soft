/**
 * @file notice-bridge.ts
 * @brief Relay action results to the host toast without moving the PLC form.
 */
import { watchActionNotices } from './modules/notices.js';

/** @brief Keep field errors and resource conflicts inline; relay only explicit action messages. */
export function connectPLCNotices() {
  if (window.parent === window) return;
  let sequence = 0;
  let stop: (() => void) | undefined;

  /** @brief Передаёт результат действия родительской странице с номером сообщения. */
  const send: Parameters<typeof watchActionNotices>[0] = (notice) =>
    window.parent.postMessage(
      { type: 'fcplcn:plc-notice', version: 1, sequence: ++sequence, notice },
      window.location.origin,
    );
  /** @brief Включает пересылку после подтверждения от родительского окна. */
  const enable = (event: MessageEvent) => {
    if (
      stop ||
      event.origin !== window.location.origin ||
      event.source !== window.parent ||
      event.data?.type !== 'fcplcn:plc-notice-enable' ||
      event.data.version !== 1
    )
      return;
    stop = watchActionNotices(send);
  };
  window.addEventListener('message', enable);
  window.addEventListener('pagehide', () => {
    stop?.();
    window.removeEventListener('message', enable);
  });
  // Older host tabs retain the inline messages until they support this handshake.
  window.parent.postMessage(
    { type: 'fcplcn:plc-notice-ready', version: 1 },
    window.location.origin,
  );
}
