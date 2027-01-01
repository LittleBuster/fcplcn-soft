/**
 * @file local-hub.mts
 * @brief Discovery and address selection for direct hub access.
 */
import { icon } from './icons.mjs';

let lastAddress = '';

/** An explicit, local login, independent of the cloud form and its saved credentials. */
export function showLocalHub() {
  if (document.querySelector<HTMLElement>('#local-hub')!) return;
  const action = 'Открыть панель';
  const dialog = document.createElement('dialog');
  dialog.id = 'local-hub';
  dialog.setAttribute('aria-labelledby', 'local-title');
  dialog.innerHTML = `
    <div class="row modal-head">
      <span class="local-symbol">${icon('wifi', 25)}</span>
      <h2 id="local-title">Локальный хаб</h2>
      <button type="button" class="bare" aria-label="Закрыть">${icon('close')}</button>
    </div>
    <p>Панель откроется в отдельном окне. Войдите с логином и паролем хаба. Интернет не нужен.</p>
    <form>
      <label for="local-address">Адрес хаба</label>
      <span class="field">${icon('controllers', 19)}<input id="local-address" name="address" placeholder="192.168.0.10 или 192.168.0.10:3000" autofocus required autocomplete="off" spellcheck="false" maxlength="160"></span>
      <small>Перед входом проверьте адрес. Используйте HTTP только в доверенной сети.</small>
      <div role="alert" hidden></div>
      <button type="submit" class="primary">${action} ${icon('arrow', 18)}</button>
    </form>
    <section>
      <div class="row">
        <h3>В этой сети</h3>
        <button type="button" class="quiet" data-refresh>${icon('refresh', 16)} Найти хабы</button>
      </div>
      <div role="status"></div>
      <div class="local-results"></div>
    </section>
  `;
  document.body.append(dialog);
  const api = window.homeCloud;
  const input = dialog.querySelector<HTMLInputElement>('input')!;
  const form = dialog.querySelector<HTMLFormElement>('form')!;
  const submit = form.querySelector<HTMLButtonElement>('button')!;
  const refresh = dialog.querySelector<HTMLButtonElement>('[data-refresh]')!;
  const close = dialog.querySelector<HTMLButtonElement>('.bare')!;
  const status = dialog.querySelector<HTMLElement>('[role=status]')!;
  const error = dialog.querySelector<HTMLElement>('[role=alert]')!;
  const list = dialog.querySelector<HTMLElement>('.local-results')!;
  let opening = false;
  input.value = lastAddress;
  input.oninput = () => {
    error.hidden = true;
  };
  close.onclick = () => dialog.close();
  dialog.oncancel = (event) => {
    if (opening) event.preventDefault();
  };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (opening) return;
    opening = true;
    const label = submit.innerHTML;
    error.hidden = true;
    submit.disabled = close.disabled = input.disabled = true;
    submit.textContent = 'Подключаемся…';
    try {
      await api.openLocalHub(input.value.trim());
      lastAddress = input.value.trim();
      dialog.close();
    } catch (reason) {
      error.textContent = (reason as Error)?.message || 'Не удалось открыть хаб. Проверьте адрес.';
      error.hidden = false;
    } finally {
      submit.disabled = close.disabled = input.disabled = false;
      submit.innerHTML = label;
      opening = false;
      if (dialog.open) input.focus();
    }
  };
  refresh.onclick = async () => {
    refresh.disabled = true;
    list.replaceChildren();
    status.textContent = 'Ищем объявления хабов…';
    try {
      const addresses = await api.discoverLocalHubs();
      if (!dialog.open) return;
      status.textContent = addresses.length
        ? `Выберите адрес и нажмите «${action}».`
        : 'Объявлений пока нет. Если знаете IP-адрес, введите его выше.';
      for (const address of addresses) {
        const button = document.createElement('button');
        button.type = 'button';
        button.innerHTML = icon('home', 18) + '<span></span>' + icon('right', 16);
        button.querySelector<HTMLElement>('span')!.textContent = address;
        button.onclick = () => {
          if (opening) return;
          input.value = address;
          error.hidden = true;
          submit.focus();
        };
        list.append(button);
      }
    } catch {
      status.textContent = 'Автопоиск недоступен. Введите IP-адрес вручную.';
    } finally {
      refresh.disabled = false;
    }
  };
  dialog.showModal();
  refresh.click();
}
