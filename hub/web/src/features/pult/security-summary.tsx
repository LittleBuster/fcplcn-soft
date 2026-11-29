import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../../shared/types.js';
import { SecurityZoneCard } from '../../components/equipment-card';
import { Icon } from '../../icons';
import { deviceName, rows, text } from '../../model';

function securityModules(snapshot: HubSnapshot) {
  return snapshot.devices.flatMap((device) => {
    const module = device.controllers.security;
    return module ? [{ device, module, zones: rows(module.data.items) }] : [];
  });
}

type SecurityModules = ReturnType<typeof securityModules>;

/** Приоритет тревоги выше отсутствующей связи; неподтверждённые модули не выглядят снятыми. */
function securitySummary(modules: SecurityModules, connected: boolean) {
  const enabled = modules.filter(({ module }) => module.data.enabled === true);
  const fresh = enabled.filter(
    ({ device, module }) =>
      connected && device.online && device.status === 'online' && module.fresh,
  );
  const alarms = fresh.filter(
    ({ module }) => module.data.triggered === true || module.data.phase === 'alarm',
  );
  const entering = fresh.some(({ module }) => module.data.phase === 'entry_delay');
  const exiting = fresh.some(({ module }) => module.data.phase === 'exit_delay');
  const armed = fresh.filter(({ module }) => module.data.armed === true);
  const disarmed = fresh.filter(({ module }) => module.data.armed === false);
  const label = alarms.length
    ? 'Тревога'
    : !enabled.length
      ? 'Не настроена'
      : fresh.length !== enabled.length
        ? 'Нет свежих данных'
        : entering
          ? 'Время на снятие'
          : exiting
            ? 'Постановка'
            : armed.length === enabled.length
              ? 'Под охраной'
              : disarmed.length === enabled.length
                ? 'Охрана снята'
                : 'Разные режимы';
  const detail = alarms.length
    ? alarms.map(({ device }) => deviceName(device)).join(', ')
    : !enabled.length
      ? 'Нет включённых модулей'
      : `${fresh.length} из ${enabled.length} PLC на связи`;
  return { label, detail, alarm: alarms.length > 0 };
}

function SecurityZonesDialog({
  modules,
  connected,
  onClose,
}: {
  modules: SecurityModules;
  connected: boolean;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [selected, setSelected] = useState('');
  const groups = modules.filter(({ zones }) => zones.length > 0);
  const deviceId = groups.some(({ device }) => device.id === selected) ? selected : '';
  const visible = deviceId ? groups.filter(({ device }) => device.id === deviceId) : groups;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      class="pult-summary-dialog pult-security-dialog"
      aria-labelledby={title}
      onClose={onClose}
    >
      <header class="pult-summary-dialog-header">
        <h2 id={title}>
          <Icon name="shield" />
          Датчики охраны
        </h2>
        <button
          type="button"
          class="button secondary small"
          onClick={() => dialog.current?.close()}
        >
          <Icon name="back" />
          Назад
        </button>
      </header>
      {groups.length ? (
        <>
          <div class="pult-security-filters" role="group" aria-label="Контроллеры охраны">
            <button
              type="button"
              class={`button small${deviceId ? ' secondary' : ''}`}
              aria-pressed={!deviceId}
              onClick={() => setSelected('')}
            >
              Все
            </button>
            {groups.map(({ device }) => (
              <button
                key={device.id}
                type="button"
                class={`button small${deviceId === device.id ? '' : ' secondary'}`}
                aria-pressed={deviceId === device.id}
                onClick={() => setSelected(device.id)}
              >
                {deviceName(device)}
              </button>
            ))}
          </div>
          {visible.map(({ device, module, zones }) => (
            <section key={device.id} class="pult-security-device" data-security-device={device.id}>
              <h3>{deviceName(device)}</h3>
              <div class="equipment-grid">
                {zones.map((item) => (
                  <SecurityZoneCard
                    key={text(item.id)}
                    device={device}
                    module={module}
                    item={item}
                    connected={connected}
                  />
                ))}
              </div>
            </section>
          ))}
        </>
      ) : (
        <p class="empty-module">Датчики охраны ещё не настроены.</p>
      )}
    </dialog>
  );
}

export function PultSecuritySummary({
  snapshot,
  connected,
}: {
  snapshot: HubSnapshot;
  connected: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const modules = securityModules(snapshot);
  const security = securitySummary(modules, connected);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        class={`pult-summary-card pult-summary-security${security.alarm ? ' pult-summary-alarm' : ''}`}
        data-pult-security
        aria-haspopup="dialog"
        title="Датчики охраны"
        onClick={() => setOpen(true)}
      >
        <span class="pult-summary-icon">
          <Icon name={security.alarm ? 'alarm' : 'shield'} />
        </span>
        <span class="pult-summary-content">
          <span class="pult-summary-label">Охрана дома</span>
          <strong>{security.label}</strong>
          <small>{security.detail}</small>
        </span>
        <Icon name="arrow" className="pult-security-open-icon" />
      </button>
      {open && (
        <SecurityZonesDialog
          modules={modules}
          connected={connected}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
