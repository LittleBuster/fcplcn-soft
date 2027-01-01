/**
 * @file security-zone-grid.tsx
 * @brief Просмотр камер и настройка привязки к датчикам охраны.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CameraSecurityBindings } from '../../../shared/cameras.js';
import type { ControllerKind, ControllerView, DeviceView } from '../../../shared/types.js';
import { api, jsonBody } from '../api';
import { PhotoDialog } from '../features/cameras/photo';
import { Icon } from '../icons';
import { text, type Row } from '../model';
import { canConfigure } from '../portal';
import { SecurityZoneCard } from './equipment-card';

/** @brief Раскладывает датчики охраны по плиткам с привязками камер. */
export function SecurityZoneGrid({
  device,
  module,
  items,
  connected,
  editable = false,
  cameraBindings,
  renderGrid = (cards) => <div class="equipment-grid">{cards}</div>,
  renderItem,
}: {
  device: DeviceView;
  module: ControllerView;
  items: Row[];
  connected: boolean;
  editable?: boolean;
  cameraBindings?: CameraSecurityBindings | null;
  renderGrid?: (cards: ComponentChildren[]) => ComponentChildren;
  renderItem?: (
    kind: ControllerKind,
    item: Row,
    card: ComponentChildren,
    headerAction?: ComponentChildren,
    onCameraSaved?: (bindings: CameraSecurityBindings) => void,
  ) => ComponentChildren;
}) {
  const [loaded, setLoaded] = useState<CameraSecurityBindings | null>(null);
  const [change, setChange] = useState<{ zoneId: string; cameraId: string } | null>(null);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{
    id: string;
    name: string;
    trigger: HTMLButtonElement;
  }>();
  const request = useRef<AbortController | null>(null);
  const initialLoad = useRef<AbortController | null>(null);
  const route = `/devices/${encodeURIComponent(device.id)}/security/cameras`;
  const supplied = cameraBindings !== undefined;
  const values = supplied ? cameraBindings : loaded;
  const canEdit = editable && canConfigure && !renderItem;

  useEffect(() => {
    if (supplied) return;
    const load = new AbortController();
    initialLoad.current = load;
    api<CameraSecurityBindings>(route, { signal: load.signal }).then(
      (data) => {
        if (!load.signal.aborted) {
          setLoaded(data);
          setError('');
        }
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
  }, [route, supplied]);

  /** @brief Применяет подтверждённое назначение камеры к выбранному датчику. */
  function cameraSaved(bindings: CameraSecurityBindings) {
    // The settings dialog can finish before the initial grid request.
    initialLoad.current?.abort();
    setLoaded(bindings);
    setError('');
  }

  /** @brief Сохраняет связь датчика с камерой, исключая параллельную запись. */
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
      if (!pending.signal.aborted) setLoaded(saved);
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
      {renderGrid(
        items.map((item) => {
          const id = text(item.id);
          const name = text(item.name, id);
          const assigned = values?.bindings[id];
          const cameraId = change?.zoneId === id ? change.cameraId : (assigned ?? '');
          const camera = values?.cameras.find(({ id }) => id === assigned);
          const cameraLabel = camera
            ? `Открыть снимок камеры ${camera.name}`
            : 'Камера не назначена';
          const previewButton = (
            <button
              type="button"
              class={renderItem ? 'button secondary small' : 'visual-action security-zone-preview'}
              aria-label={cameraLabel}
              title={cameraLabel}
              aria-haspopup={camera ? 'dialog' : undefined}
              disabled={!camera || change?.zoneId === id}
              data-security-camera-preview={id}
              onClick={(event) => {
                if (camera) setPreview({ ...camera, trigger: event.currentTarget });
              }}
            >
              <Icon name="camera" />
            </button>
          );
          const card = (
            <SecurityZoneCard
              key={`security/${id}`}
              device={device}
              module={module}
              item={item}
              connected={connected}
              action={renderItem ? null : previewButton}
            >
              {canEdit && values && id && (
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
          return renderItem ? renderItem('security', item, card, previewButton, cameraSaved) : card;
        }),
      )}
      {preview && (
        <PhotoDialog
          key={preview.id}
          id={preview.id}
          name={preview.name}
          close={() => {
            setPreview(undefined);
            preview.trigger.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
