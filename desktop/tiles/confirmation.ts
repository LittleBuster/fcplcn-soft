/**
 * @file confirmation.ts
 * @brief In-app confirmations and input validation.
 */
/** Keep confirmations in Home's top layer, even when requested by the embedded PLC editor. */
export async function confirmAction(message: string, accept = 'Подтвердить', danger = false) {
  const frame = window.frameElement;
  const host = frame?.ownerDocument ?? document;
  if (host.querySelector('dialog.home-confirm[open]')) return false;
  const dialog = host.createElement('dialog');
  dialog.className = 'home-confirm home-form';
  dialog.setAttribute('aria-labelledby', 'home-confirm-title');
  dialog.setAttribute('role', 'alertdialog');
  dialog.innerHTML = `
    <div class="row modal-head">
      <span class="confirm-symbol">
        <svg class="icon" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.1"/>
        </svg>
      </span>
      <h2 id="home-confirm-title"></h2>
      <button type="button" class="bare" aria-label="Закрыть">
        <svg class="icon" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>
      </button>
    </div>
    <p id="home-confirm-detail"></p>
    <div class="actions">
      <button type="button" class="cancel" autofocus>Отмена</button>
      <button type="button" class="primary" data-accept></button>
    </div>`;
  const split = message.indexOf('? ');
  dialog.querySelector('h2')!.textContent = split < 0 ? message : message.slice(0, split + 1);
  const detail = dialog.querySelector('p')!;
  if (split < 0) detail.remove();
  else {
    detail.textContent = message.slice(split + 2);
    dialog.setAttribute('aria-describedby', detail.id);
  }
  dialog.classList.toggle('danger', danger);
  const approve = dialog.querySelector<HTMLButtonElement>('[data-accept]')!;
  approve.textContent = accept;
  const cancel = () => dialog.close();
  dialog.querySelector<HTMLButtonElement>('.bare')!.onclick = cancel;
  dialog.querySelector<HTMLButtonElement>('.cancel')!.onclick = cancel;
  approve.onclick = () => dialog.close('accepted');
  host.body.append(dialog);
  return new Promise<boolean>((resolve) => {
    window.addEventListener('pagehide', cancel, { once: true });
    dialog.onclose = () => {
      window.removeEventListener('pagehide', cancel);
      dialog.remove();
      resolve(dialog.returnValue === 'accepted' && (!frame || frame.isConnected));
    };
    dialog.showModal();
  });
}

/** Leave native validation and existing tab selection in charge of finding the invalid field. */
export function styleValidation(root: Document | ShadowRoot) {
  let pending = false;
  root.addEventListener(
    'invalid',
    (event) => {
      const field = event.target;
      if (!(
        field instanceof HTMLInputElement ||
        field instanceof HTMLSelectElement ||
        field instanceof HTMLTextAreaElement
      ))
        return;
      event.preventDefault();
      if (pending) return;
      pending = true;
      // Let the browser finish dispatching invalid for the whole form first.
      setTimeout(() => {
        pending = false;
        if (!field.isConnected || !field.matches(':invalid')) return;
        field.focus();
        const hint = document.createElement('div');
        hint.className = 'home-field-hint';
        hint.popover = 'manual';
        hint.setAttribute('role', 'alert');
        hint.textContent = field.validationMessage;
        document.querySelector('.home-field-hint')?.remove();
        document.body.append(hint);
        hint.showPopover({ source: field });
        const life = new AbortController();
        const clear = () => {
          life.abort();
          clearTimeout(timer);
          hint.remove();
        };
        const timer = setTimeout(clear, 5000);
        for (const type of ['blur', 'input', 'change'])
          field.addEventListener(type, clear, { signal: life.signal });
      });
    },
    true,
  );
}
