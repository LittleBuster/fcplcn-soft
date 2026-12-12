/** @file Share the action notice sources between the PLC page and the embedded editor. */
const noticeIds = [
  'notice',
  'hardware-action-notice',
  'sockets-notice',
  'lights-notice',
  'meteo-notice',
  'rs485-notice',
  'thermostats-notice',
  'heating-notice',
  'security-notice',
  'tanks-notice',
  'irrigation-notice',
  'buttons-notice',
  'leaks-notice',
  'power-notice',
  'firmware-notice',
  'config-backup-notice',
];

/** Relay explicit action results. Field errors and warnings about the current form stay inline. */
export function watchActionNotices(present) {
  const sources = noticeIds.map((id) => document.getElementById(id)).filter(Boolean);
  const previous = new Map();
  let active = null;

  const visible = (element) => !element.closest('[hidden]');
  const update = () => {
    let next = null;
    for (const element of sources) {
      const text = element.textContent.trim().slice(0, 4096);
      const tone = element.classList.contains('error')
        ? 'error'
        : element.classList.contains('success')
          ? 'success'
          : 'warning';
      const key = text ? JSON.stringify([tone, text]) : '';
      const changed = previous.get(element) !== key;
      previous.set(element, key);
      // Do not reannounce an old result when a panel becomes visible again.
      if (changed && key && visible(element)) next = { element, key, notice: { tone, text } };
    }
    if (next) {
      active = next;
      present(next.notice);
    } else if (
      active &&
      (previous.get(active.element) !== active.key || !visible(active.element))
    ) {
      active = null;
      present(null);
    }
  };

  for (const element of sources) element.dataset.fcplcnActionNotice = '';
  document.documentElement.dataset.fcplcnNoticeRelay = 'true';
  update();
  const observer = new MutationObserver(update);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['hidden', 'class'],
  });
  return () => observer.disconnect();
}

export function startStandaloneActionToast() {
  const embedded = document.querySelector('meta[name="fcplcn-hub-embedded"]')?.content === 'true';
  if (embedded && window.parent !== window) return;

  const toast = document.getElementById('action-toast');
  const text = document.getElementById('action-toast-text');
  const dismiss = () => {
    toast.hidden = true;
    text.textContent = '';
  };
  toast.querySelector('button').addEventListener('click', dismiss);
  watchActionNotices((notice) => {
    if (!notice) {
      dismiss();
      return;
    }
    toast.className = `notice action-toast ${notice.tone}`;
    toast.hidden = false;
    text.textContent = notice.text;
  });
}
