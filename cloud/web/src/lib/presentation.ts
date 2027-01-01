/**
 * @file presentation.ts
 * @brief Подписи ролей, форматирование дат и копирование пользовательских значений.
 */
import type { CloudRole } from '../../../shared/api.js';

/** Названия облачных ролей; право управления охраной назначается отдельно. */
export const roles: Record<CloudRole, string> = {
  owner: 'Владелец',
  operator: 'Пользователь',
  viewer: 'Наблюдатель',
};

/** Форматирует время для пользователя, отдельно обозначая отсутствие первого подключения. */
export const date = (value: string | null) =>
  value
    ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
    : 'Ещё не подключался';

/** Возвращает пригодное для интерфейса сообщение без предположений о типе исключения. */
export const failure = (error: unknown) =>
  error instanceof Error ? error.message : 'Не удалось выполнить действие';

/** Копирует значение; если Clipboard API недоступен, оставляет способ скопировать вручную. */
export async function copy(text: string) {
  const host =
    document.activeElement?.shadowRoot ??
    (window.fcplcnConfirm && document.querySelector('[data-home-panel]')?.shadowRoot);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (!host) {
      if (!window.fcplcnConfirm) window.prompt('Скопируйте значение:', text);
      return false;
    }
    // Electron does not support window.prompt. Keep the field in the current
    // panel so it is removed with any one-time codes when the user leaves.
    if (!host.isConnected) return false;
    const dialog = document.createElement('dialog');
    const title = document.createElement('label');
    const field = document.createElement('textarea');
    const close = document.createElement('button');
    dialog.className = 'panel copy-dialog';
    title.textContent = 'Скопируйте значение';
    field.value = text;
    field.readOnly = true;
    field.rows = Math.min(12, text.split('\n').length + 1);
    close.textContent = 'Закрыть';
    close.className = 'button secondary';
    close.onclick = () => dialog.close();
    title.append(field);
    dialog.append(title, close);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    host.append(dialog);
    dialog.showModal();
    field.select();
    return false;
  }
}
