/**
 * @file security-summary.tsx
 * @brief Сводка охраны дома и группировка датчиков по ПЛК.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { CameraSecurityDeviceBindings } from '../../../../shared/cameras.js';
import { securityPhase } from '../../../../shared/controller-items.js';
import type { HubSnapshot } from '../../../../shared/types.js';
import { api } from '../../api';
import { SecurityZoneGrid } from '../../components/security-zone-grid';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { Icon } from '../../icons';
import { deviceName, rows } from '../../model';
import { type PultSecurityEntry, pultFresh } from './model';
import { SecurityTile } from './security-tile';

/** @brief Собирает охранные модули и датчики всех контроллеров дома. */
function securityModules(snapshot: HubSnapshot) {
  return snapshot.devices.flatMap((device) => {
    const module = device.controllers.security;
    return module ? [{ device, module, zones: rows(module.data.items) }] : [];
  });
}

type SecurityModules = ReturnType<typeof securityModules>;

/** @brief Приоритет тревоги выше отсутствующей связи; неподтверждённые модули не выглядят снятыми. */
function securitySummary(modules: SecurityModules, connected: boolean) {
  const enabled = modules.filter(({ module }) => module.data.enabled === true);
  const fresh = enabled.filter(
    ({ device, module }) =>
      connected && device.online && device.status === 'online' && module.fresh,
  );
  const alarms = fresh.filter(({ module }) => securityPhase(module.data) === 'alarm');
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

/** @brief Группирует охранные зоны по ПЛК и позволяет выбрать контроллер. */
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
  const [cameraBindings, setCameraBindings] = useState<CameraSecurityDeviceBindings['devices']>({});
  const [cameraError, setCameraError] = useState('');
  const groups = modules.filter(({ zones }) => zones.length > 0);
  const hasZones = groups.length > 0;
  const deviceId = groups.some(({ device }) => device.id === selected) ? selected : '';
  const visible = deviceId ? groups.filter(({ device }) => device.id === deviceId) : groups;

  useHistoryDialog(dialog);

  useEffect(() => {
    if (!hasZones) return;
    const request = new AbortController();
    api<CameraSecurityDeviceBindings>('/security/cameras', {
      signal: request.signal,
    }).then(
      ({ devices }) => {
        if (!request.signal.aborted) {
          setCameraBindings(devices);
          setCameraError('');
        }
      },
      (reason: unknown) => {
        if (!request.signal.aborted)
          setCameraError(
            reason instanceof Error ? reason.message : 'Не удалось прочитать привязки камер.',
          );
      },
    );
    return () => request.abort();
  }, [hasZones, connected]);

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
      {hasZones ? (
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
          {cameraError && (
            <p class="inline-error" role="alert">
              {cameraError}
            </p>
          )}
          {visible.map(({ device, module, zones }) => (
            <section key={device.id} class="pult-security-device" data-security-device={device.id}>
              <h3>{deviceName(device)}</h3>
              <SecurityZoneGrid
                device={device}
                module={module}
                items={zones}
                connected={connected}
                cameraBindings={cameraBindings[device.id] ?? null}
              />
            </section>
          ))}
        </>
      ) : (
        <p class="empty-module">Датчики охраны ещё не настроены.</p>
      )}
    </dialog>
  );
}

/** @brief Открывает состояние охраны из сетки устройств пульта. */
export function PultSecurityTile({
  entry,
  connected,
  openDevice,
}: {
  entry: PultSecurityEntry;
  connected: boolean;
  openDevice: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { device, module, key } = entry;
  const { data } = module;
  const online = pultFresh(entry, connected) && data.enabled === true;
  return (
    <>
      <SecurityTile
        channel={{
          id: key,
          name: 'Охрана',
          deviceName: deviceName(device),
          online,
          phase: securityPhase(data),
          value: typeof data.armed === 'boolean' ? data.armed : null,
        }}
        open={() => setOpen(true)}
        openDevice={() => openDevice(device.id)}
      />
      {open && (
        <SecurityZonesDialog
          modules={[{ device, module, zones: rows(data.items) }]}
          connected={connected}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** @brief Сводит режимы охранных модулей дома в один индикатор. */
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
