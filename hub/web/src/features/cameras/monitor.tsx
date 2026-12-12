/** @file Монитор камер с раскладкой, сохранённой для выбранного дома. */
import type { RefObject } from 'preact';
import { useId, useRef, useState } from 'preact/hooks';
import type { CameraView } from '../../../../shared/cameras.js';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { Icon } from '../../icons';
import { homeId } from '../../portal';
import { CameraMonitorVideo } from './video';
import './monitor.css';

const layouts = {
  '1': { label: '1 камера', slots: 1 },
  '4': { label: '4 камеры', slots: 4 },
  '9': { label: '9 камер', slots: 9 },
  focus: { label: '1 крупная + 5 малых', slots: 6 },
};

type MonitorLayout = keyof typeof layouts;
type MonitorSettings = { layout: MonitorLayout; cameras: string[] };

const storageKey = homeId ? `fcplcn.camera-monitor.${homeId}` : 'fcplcn.camera-monitor';
const slots = Array.from({ length: layouts['9'].slots }, (_, index) => index);

function isLayout(value: string): value is MonitorLayout {
  return Object.hasOwn(layouts, value);
}

function monitorSettings(): MonitorSettings {
  try {
    const saved = JSON.parse(
      localStorage.getItem(storageKey) ?? 'null',
    ) as Partial<MonitorSettings> | null;
    if (
      typeof saved?.layout === 'string' &&
      isLayout(saved.layout) &&
      Array.isArray(saved.cameras)
    ) {
      const assigned = new Set<string>();
      const cameras = saved.cameras.slice(0, slots.length).map((id) => {
        if (typeof id !== 'string' || assigned.has(id)) return '';
        assigned.add(id);
        return id;
      });
      return { layout: saved.layout, cameras };
    }
  } catch {
    // Монитор работает и при отключённом хранилище браузера.
  }
  return { layout: '4', cameras: [] };
}

export function CameraMonitor({
  cameras,
  videoReleaseFor,
  close,
}: {
  cameras: CameraView[];
  videoReleaseFor: (id: string) => RefObject<Promise<void>>;
  close: () => void;
}) {
  const [settings, setSettings] = useState(monitorSettings);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLElement>(null);
  const title = useId();
  useHistoryDialog(dialog);

  function save(next: MonitorSettings) {
    setSettings(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Текущая раскладка остаётся доступной до закрытия окна.
    }
  }

  function assign(slot: number, camera: string) {
    const cameras = slots.map((index) => {
      if (index === slot) return camera;
      const other = settings.cameras[index] ?? '';
      return other === camera ? '' : other;
    });
    save({ ...settings, cameras });
  }

  async function changeFullscreen(enter: boolean) {
    const element = frame.current;
    if (!element) return;
    setError('');
    try {
      if (enter) await element.requestFullscreen();
      else await document.exitFullscreen();
    } catch {
      setError('Не удалось переключить полноэкранный режим.');
    }
  }

  function dismiss() {
    dialog.current?.close();
    close();
  }

  return (
    <dialog
      class="camera-monitor"
      ref={dialog}
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        if (document.fullscreenElement === frame.current) void changeFullscreen(false);
        else dismiss();
      }}
    >
      <section
        class="camera-monitor-frame"
        ref={frame}
        onDblClick={(event) => {
          if (document.fullscreenElement !== frame.current) return;
          event.preventDefault();
          void changeFullscreen(false);
        }}
      >
        <header class="camera-monitor-header">
          <h2 id={title}>
            <Icon name="monitor" /> Монитор камер
          </h2>
          <div class="camera-monitor-actions">
            <label>
              Раскладка
              <select
                data-camera-monitor-layout
                value={settings.layout}
                onChange={(event) => {
                  const layout = event.currentTarget.value;
                  if (isLayout(layout)) save({ ...settings, layout });
                }}
              >
                {Object.entries(layouts).map(([id, { label }]) => (
                  <option value={id} key={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              class="button secondary small"
              onClick={() => void changeFullscreen(true)}
              disabled={!document.fullscreenEnabled}
              title="Выход по Esc или двойному щелчку"
              data-camera-monitor-fullscreen
            >
              <Icon name="fullscreen" />
              На весь экран
            </button>
            <button type="button" class="button secondary small" onClick={dismiss}>
              Закрыть
            </button>
          </div>
        </header>
        {error && (
          <p class="camera-error" role="alert">
            {error}
          </p>
        )}
        <div class={`camera-monitor-grid camera-monitor-grid--${settings.layout}`}>
          {slots.slice(0, layouts[settings.layout].slots).map((slot) => {
            const camera = cameras.find(({ id }) => id === settings.cameras[slot]);
            return (
              <div class="camera-monitor-tile" key={slot} data-camera-monitor-tile={slot}>
                {camera ? (
                  <CameraMonitorVideo
                    key={camera.id}
                    id={camera.id}
                    name={camera.name}
                    videoRelease={videoReleaseFor(camera.id)}
                  />
                ) : (
                  <div class="camera-monitor-empty" aria-hidden="true">
                    <Icon name="camera-off" />
                  </div>
                )}
                <select
                  aria-label={`Камера для плитки ${slot + 1}`}
                  data-camera-monitor-camera
                  value={camera?.id ?? ''}
                  disabled={!cameras.length}
                  onChange={(event) => assign(slot, event.currentTarget.value)}
                >
                  <option value="">{cameras.length ? 'Без камеры' : 'Камер пока нет'}</option>
                  {cameras.map(({ id, name }) => (
                    <option value={id} key={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
      </section>
    </dialog>
  );
}
