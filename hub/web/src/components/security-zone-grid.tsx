/** @file Camera assignments for security sensors are managed on the hub. */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CameraSecurityBindings } from '../../../shared/cameras.js';
import type { ControllerView, DeviceView } from '../../../shared/types.js';
import { api, jsonBody } from '../api';
import { Icon } from '../icons';
import { text, type Row } from '../model';
import { canConfigure } from '../portal';
import { SecurityZoneCard } from './equipment-card';

export function SecurityZoneGrid({
  device,
  module,
  items,
  connected,
}: {
  device: DeviceView;
  module: ControllerView;
  items: Row[];
  connected: boolean;
}) {
  const [values, setValues] = useState<CameraSecurityBindings | null>(null);
  const [change, setChange] = useState<{ zoneId: string; cameraId: string } | null>(null);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const route = `/devices/${encodeURIComponent(device.id)}/security/cameras`;

  useEffect(() => {
    if (!canConfigure) return;
    const load = new AbortController();
    api<CameraSecurityBindings>(route, { signal: load.signal }).then(
      (data) => {
        if (!load.signal.aborted) setValues(data);
      },
      (reason: unknown) => {
        if (!load.signal.aborted)
          setError(reason instanceof Error ? reason.message : 'Не удалось прочитать список камер.');
      },
    );
    return () => {
      load.abort();
      request.current?.abort();
    };
  }, [route]);

  async function save(zoneId: string, cameraId: string) {
    if (request.current) return;
    const pending = new AbortController();
    request.current = pending;
    setChange({ zoneId, cameraId });
    setError('');
    try {
      const saved = await api<CameraSecurityBindings>(route, {
        method: 'PUT',
        ...jsonBody({ zoneId, cameraId: cameraId || null }),
        signal: pending.signal,
      });
      if (!pending.signal.aborted) setValues(saved);
    } catch (reason) {
      if (!pending.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Не удалось сохранить камеру.');
    } finally {
      request.current = null;
      if (!pending.signal.aborted) setChange(null);
    }
  }

  return (
    <>
      {error && (
        <p class="inline-error" role="alert">
          {error}
        </p>
      )}
      <div class="equipment-grid">
        {items.map((item) => {
          const id = text(item.id);
          const name = text(item.name, id);
          const cameraId = change?.zoneId === id ? change.cameraId : (values?.bindings[id] ?? '');
          return (
            <SecurityZoneCard
              key={id}
              device={device}
              module={module}
              item={item}
              connected={connected}
            >
              {values && id && (
                <label class="security-zone-camera">
                  <span>
                    <Icon name="camera" /> Фото при тревоге
                  </span>
                  <select
                    aria-label={`Камера для датчика ${name}`}
                    data-security-camera={id}
                    value={cameraId}
                    disabled={Boolean(change) || !values.cameras.length}
                    onChange={(event) => void save(id, event.currentTarget.value)}
                  >
                    <option value="">
                      {values.cameras.length ? 'Без камеры' : 'Камер пока нет'}
                    </option>
                    {values.cameras.map((camera) => (
                      <option key={camera.id} value={camera.id}>
                        {camera.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </SecurityZoneCard>
          );
        })}
      </div>
    </>
  );
}
