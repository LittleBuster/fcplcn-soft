/**
 * @file security.mts
 * @brief House security summary and controller details.
 */
import type { Dashboard, State, Channel, Modal, Notice } from '../model.js';
// Both the home list and the remote must account for unconfirmed controllers,
// even when the last reported state of every visible zone looks normal.
/** @brief Summarize armed states and outstanding alarms across controllers. */
export function securitySummary(data: Dashboard) {
  const house = data.houseSecurity;
  const channels = data.devices.filter(
    (d) => d.controller === 'security' && d.tile?.module?.data?.enabled !== false,
  );
  if (!channels.length && !house?.devices.length && !house?.lastEvent) return null;
  if (!data.online) return { label: 'Хаб недоступен', tone: 'red' };
  const configured = house?.devices.filter((d) => d.enabled && d.configured) || [];
  const phases = new Set([
    ...channels.filter((d) => d.online).map((d) => d.tile?.module?.data?.phase),
    ...configured.filter((d) => d.online).map((d) => d.phase),
  ]);
  if (phases.has('alarm') || channels.some((d) => d.online && d.triggered))
    return { label: 'Тревога', tone: 'red' };
  if (phases.has('entry_delay')) return { label: 'Время на снятие' };
  if (phases.has('exit_delay')) return { label: 'Постановка на охрану', compact: 'Постановка' };
  if (house?.busy) return { label: 'Смена режима' };
  const check = { label: 'Проверьте охрану', compact: 'Проверить' };
  if (
    house?.error ||
    (house?.desiredArmed != null && configured.some((d) => d.status !== 'confirmed'))
  )
    return check;
  if (!channels.length && !configured.length) return { label: 'Охрана не настроена', compact: '—' };
  if (channels.some((d) => !d.online) || configured.some((d) => !d.online))
    return { label: 'Нет свежих данных', compact: 'Нет данных' };
  const states = [...channels.map((d) => d.value), ...configured.map((d) => d.actualArmed)];
  if (states.every((value) => value === true))
    return { label: 'Под охраной', compact: 'Включена', tone: 'mint' };
  if (states.every((value) => value === false))
    return { label: 'Охрана снята', compact: 'Снята', tone: 'mint' };
  return check;
}

// Keep the dialog (including an open camera and the selected PLC) across dashboard refreshes.
type SecurityDialog = {
  owner: State;
  homeId: string;
  container: HTMLElement;
  dialog: HTMLDialogElement;
  dispose: () => void;
  panel?: import('./cameras.js').SecurityPanel;
};
let active: SecurityDialog | undefined;

/** @brief Refresh an already open house security panel. */
export function refreshSecurity(state: State) {
  if (!active) return;
  const { owner, homeId, container, dialog, panel, dispose } = active;
  if (
    state !== owner ||
    state.home?.id !== homeId ||
    !state.data ||
    state.problem ||
    !dialog.open ||
    !container.isConnected
  ) {
    dispose();
    if (dialog.open && container.isConnected) dialog.close();
    return;
  }
  panel?.update({
    online: state.data.online,
    houseSecurity: state.data.houseSecurity,
    channels: state.data.devices.filter((item) => item.controller === 'security'),
  });
}

/** @brief Show the sensor tiles and controller controls for a home. */
export async function openSecurity(
  state: State,
  modal: Modal,
  toggle: (device: Channel) => void,
  handleFailure: (error: Notice) => void,
  initialDeviceId?: string,
) {
  active?.dispose();
  modal('Охрана дома', '<div data-sensor-cameras></div>');
  const dialog = document.querySelector<HTMLDialogElement>('#dialog')!;
  const container = dialog.querySelector<HTMLElement>('[data-sensor-cameras]')!;
  const homeId = state.home.id;
  const page: SecurityDialog = { owner: state, homeId, container, dialog, dispose };
  active = page;
  const current = () =>
    active === page && state.home?.id === homeId && dialog.open && container.isConnected;
  function dispose() {
    dialog.removeEventListener('close', dispose);
    if (active === page) active = undefined;
    page.panel?.unmount();
  }
  dialog.addEventListener('close', dispose);
  try {
    const { mountCameras } = await import('./cameras.js');
    if (!current()) return;
    page.panel = mountCameras(container, {
      home: state.home,
      api: state.api,
      expired: () => {
        if (current()) handleFailure({ code: 'SESSION_EXPIRED' });
      },
      security: {
        initialDeviceId,
        toggle(id, expected) {
          if (!current() || !state.data?.online || state.home.role === 'viewer') return;
          const item = state.data.devices.find((d) => d.controller === 'security' && d.id === id);
          if (!item?.online || !item.writable || item.value !== expected) return;
          dispose();
          dialog.close();
          toggle(item);
        },
      },
    });
    refreshSecurity(state);
  } catch {
    if (current()) container.textContent = 'Не удалось открыть сведения об охране.';
  }
}
