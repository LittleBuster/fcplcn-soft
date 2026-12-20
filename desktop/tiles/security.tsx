import { useEffect, useState } from 'preact/hooks';
import type { CameraSecurityDeviceBindings } from '../../hub/shared/cameras';
import type { HouseSecurityView } from '../../hub/shared/types';
import { securitySensorPresentation } from '../../hub/shared/controller-items';
import { HouseSecurityStatus } from '../../hub/web/src/house-security';
import { PhotoDialog } from '../../hub/web/src/features/cameras/photo';
import { Icon } from '../../hub/web/src/icons';
import { api, type security } from './camera-bridge';
import './security.css';

interface Channel {
  id: string;
  deviceId: string;
  deviceName: string;
  room: string;
  online: boolean;
  value: boolean | null;
  writable: boolean;
  triggered?: boolean | null;
  reason?: string;
  remaining?: number | null;
  siren?: boolean | null;
  tile: { module?: { data: { phase?: string; enabled: boolean; readyToArm?: boolean } } };
  zones?: {
    id: string;
    name: string;
    input: string;
    sensorType?: string;
    active: boolean | null;
    latched: boolean;
    error: string;
  }[];
}

export interface SecuritySnapshot {
  channels: Channel[];
  houseSecurity?: HouseSecurityView;
  online: boolean;
}

function status(channel: Channel, online: boolean) {
  const data = channel.tile.module?.data;
  if (data?.enabled === false) return 'Модуль выключен';
  if (!online || !channel.online) return 'Нет свежих данных';
  if (channel.triggered) return 'Тревога';
  if (data?.phase === 'entry_delay') return 'Время на снятие';
  if (data?.phase === 'exit_delay') return 'Постановка на охрану';
  if (channel.value === null) return 'Нет данных';
  if (channel.value) return 'Под охраной';
  return data?.readyToArm === false ? 'Охрана снята · Постановка недоступна' : 'Охрана снята';
}

export function SecurityDetails({
  channels,
  online,
  houseSecurity,
  initialDeviceId,
  toggle,
}: SecuritySnapshot & NonNullable<typeof security>) {
  const [selected, select] = useState(initialDeviceId || '');
  const [bindings, setBindings] = useState<CameraSecurityDeviceBindings['devices']>({});
  const [error, setError] = useState('');
  const [photo, setPhoto] = useState<{ id: string; name: string }>();
  const hasZones = channels.some((channel) => channel.zones?.length);
  useEffect(() => {
    if (!hasZones || !online) {
      setPhoto(undefined);
      setBindings({});
      setError('');
      return;
    }
    const request = new AbortController();
    void api<CameraSecurityDeviceBindings>('/security/cameras', { signal: request.signal })
      .then(({ devices }) => {
        if (request.signal.aborted) return;
        setBindings(devices);
        setError('');
      })
      .catch((reason) => {
        if (!request.signal.aborted) setError(reason.message);
      });
    return () => request.abort();
  }, [hasZones, online]);
  const filter = channels.some((channel) => channel.deviceId === selected) ? selected : '';
  const visible = filter ? channels.filter((channel) => channel.deviceId === filter) : channels;
  return (
    <div class="security-details">
      <HouseSecurityStatus view={houseSecurity} unavailable={!online} />
      {channels.length > 1 && (
        <div class="security-filters" role="group" aria-label="Контроллеры охраны">
          {[{ deviceId: '', deviceName: 'Все' }, ...channels].map(({ deviceId, deviceName }) => (
            <button
              key={deviceId}
              type="button"
              class={'button small' + (filter === deviceId ? '' : ' secondary')}
              data-security-filter={deviceId}
              aria-pressed={filter === deviceId}
              onClick={() => select(deviceId)}
            >
              {deviceName}
            </button>
          ))}
        </div>
      )}
      {error && online && (
        <p role="alert" class="camera-error">
          {error}
        </p>
      )}
      {!channels.length && <p>Данные контроллеров охраны недоступны.</p>}
      {visible.map((channel) => {
        const { id, deviceId, deviceName, room, remaining, value, siren, reason } = channel;
        const fresh = online && channel.online;
        const bound = bindings[deviceId];
        return (
          <section class="security-device" key={id} data-security-device={deviceId}>
            <header>
              <div>
                <h3>
                  {deviceName}
                  {room && room !== deviceName && <small> · {room}</small>}
                </h3>
                <p class={fresh && channel.triggered ? 'alarm' : ''}>
                  {status(channel, online)}
                  {fresh && remaining != null && remaining > 0 && ' · ' + remaining + ' с'}
                  {fresh &&
                    typeof siren === 'boolean' &&
                    (siren ? ' · Сирена включена' : ' · Сирена выключена')}
                </p>
                {fresh && reason && <p class="alarm">{reason}</p>}
              </div>
              {fresh && channel.writable && typeof value === 'boolean' && (
                <button
                  class="button secondary small"
                  type="button"
                  data-security-action={deviceId}
                  onClick={() => toggle(id, value)}
                >
                  <Icon name="shield" />
                  {value ? 'Снять с охраны' : 'Поставить под охрану'}
                </button>
              )}
            </header>
            {channel.zones?.map((zone) => {
              const camera = bound?.cameras.find(({ id }) => id === bound.bindings[zone.id]);
              const label = camera ? 'Открыть снимок камеры ' + camera.name : 'Камера не назначена';
              const sensor = securitySensorPresentation(zone.sensorType);
              const alarm = fresh && (zone.active || zone.latched || zone.error);
              const caption = !fresh
                ? 'Нет свежих данных'
                : zone.error ||
                  (zone.active
                    ? 'Сработка'
                    : zone.latched
                      ? 'Сработал ранее'
                      : zone.active === false
                        ? 'Норма'
                        : 'Нет данных входа');
              return (
                <div class="sensor-camera" key={zone.id} data-security-zone={zone.id}>
                  <Icon name={sensor.icon} />
                  <div>
                    <strong>{zone.name}</strong>
                    <small>
                      {sensor.label}
                      {zone.input && ' · ' + zone.input}
                    </small>
                  </div>
                  <span class={alarm ? 'alarm' : fresh && zone.active === false ? 'normal' : ''}>
                    {caption}
                  </span>
                  <button
                    type="button"
                    class="button secondary small"
                    title={label}
                    aria-label={label}
                    aria-haspopup="dialog"
                    data-security-camera-preview={zone.id}
                    disabled={!online || !camera}
                    onClick={() => setPhoto(camera)}
                  >
                    <Icon name="camera" />
                    {camera?.name}
                  </button>
                </div>
              );
            })}
          </section>
        );
      })}
      {online && photo && <PhotoDialog {...photo} close={() => setPhoto(undefined)} />}
    </div>
  );
}
