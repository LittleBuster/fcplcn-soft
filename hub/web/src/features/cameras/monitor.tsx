/**
 * @file monitor.tsx
 * @brief Монитор камер с раскладкой, сохранённой для выбранного дома.
 */
import type { RefObject } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import {
  MAX_MONITOR_NAME,
  monitorLayouts as layouts,
  monitorLayout,
  type CameraView,
  type MonitorSettings,
  type MonitorView,
} from '../../../../shared/cameras.js';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { Icon } from '../../icons';
import { loadMonitor, screens, selectScreen, slots, writeScreen } from './monitor-settings';
import { CameraMonitorVideo } from './video';
import './monitor.css';

const empty: MonitorSettings = { layout: '4', cameras: [] };

/** @brief Показывает сетку видеопотоков и редактор назначений камер. */
export function CameraMonitor({
  cameras,
  videoReleaseFor,
  close,
}: {
  cameras: CameraView[];
  videoReleaseFor: (id: string) => RefObject<Promise<void>>;
  close: () => void;
}) {
  const [view, setView] = useState<MonitorView>();
  const [screen, setScreen] = useState(1);
  const [draftName, setDraftName] = useState<string | null>(null);
  const [settings, setSettings] = useState(empty);
  const [busy, setBusy] = useState(true);
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLElement>(null);
  const title = useId();
  useHistoryDialog(dialog);

  /** @brief Применяет новую конфигурацию монитора к выбранному экрану. */
  function show(next: MonitorView, number: number) {
    setView(next);
    setScreen(number);
    setSettings(next.screens.find((entry) => entry.screen === number) ?? empty);
  }

  useEffect(() => {
    const controller = new AbortController();
    const ids = new Set(cameras.map((camera) => camera.id));
    void loadMonitor(ids, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) show(result.view, result.screen);
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setWarning(
            error instanceof Error ? error.message : 'Не удалось получить раскладки с хаба.',
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, []);

  /** @brief Сохраняет изменённую раскладку текущего экрана на хабе. */
  async function save(next: MonitorSettings) {
    setSettings(next);
    if (!view) return;
    setBusy(true);
    try {
      show(await writeScreen(view, screen, next), screen);
      setWarning('');
    } catch (error) {
      setWarning(error instanceof Error ? error.message : 'Не удалось сохранить раскладку.');
    } finally {
      setBusy(false);
    }
  }

  /** @brief Изменяет назначение камеры в выбранной ячейке монитора. */
  function assign(slot: number, camera: string) {
    const cameras = slots.map((index) => {
      if (index === slot) return camera;
      const other = settings.cameras[index] ?? '';
      return other === camera ? '' : other;
    });
    void save({ ...settings, cameras });
  }

  /** @brief Переключает полноэкранный режим монитора. */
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

  /** @brief Закрывает монитор и уведомляет страницу камер. */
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
        if (frame.current?.matches(':fullscreen')) void changeFullscreen(false);
        else if (draftName !== null) setDraftName(null);
        else dismiss();
      }}
    >
      <section
        class="camera-monitor-frame"
        ref={frame}
        onDblClick={(event) => {
          if (!frame.current?.matches(':fullscreen')) return;
          event.preventDefault();
          void changeFullscreen(false);
        }}
      >
        <header class="camera-monitor-header">
          <h2 id={title}>
            <Icon name="monitor" /> Монитор камер
          </h2>
          <div class="camera-monitor-actions">
            {draftName !== null ? (
              <form
                class="camera-monitor-screen"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy) return;
                  const name = draftName.trim();
                  if (name !== (settings.name ?? '')) void save({ ...settings, name });
                  setDraftName(null);
                }}
              >
                <input
                  type="text"
                  aria-label="Название экрана"
                  placeholder={`Экран ${screen}`}
                  autoFocus
                  maxLength={MAX_MONITOR_NAME}
                  value={draftName}
                  onInput={(event) => setDraftName(event.currentTarget.value)}
                />
                <button
                  type="submit"
                  class="button small"
                  disabled={busy}
                  title="Сохранить название"
                  aria-label="Сохранить название"
                >
                  <Icon name="check" />
                </button>
                <button
                  type="button"
                  class="button secondary small"
                  onClick={() => setDraftName(null)}
                >
                  Отмена
                </button>
              </form>
            ) : (
              <div class="camera-monitor-screen">
                <label>
                  Экран
                  <select
                    data-camera-monitor-screen
                    value={screen}
                    disabled={!view || busy}
                    onChange={(event) => {
                      if (!view) return;
                      const number = Number(event.currentTarget.value);
                      selectScreen(view.owner, number);
                      show(view, number);
                      setWarning('');
                    }}
                  >
                    {screens.map((number) => {
                      const name = view?.screens.find((entry) => entry.screen === number)?.name;
                      return (
                        <option value={number} key={number}>
                          {name ? `${number} · ${name}` : number}
                        </option>
                      );
                    })}
                  </select>
                </label>
                <button
                  type="button"
                  class="button secondary small"
                  title="Переименовать экран"
                  aria-label="Переименовать экран"
                  disabled={!view || busy}
                  onClick={() => setDraftName(settings.name ?? '')}
                >
                  <Icon name="pencil" />
                </button>
              </div>
            )}
            <label>
              Раскладка
              <select
                data-camera-monitor-layout
                disabled={busy}
                value={settings.layout}
                onChange={(event) => {
                  const layout = event.currentTarget.value;
                  if (monitorLayout(layout)) void save({ ...settings, layout });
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
        {warning && (
          <p class="camera-error" role="alert">
            {warning} Изменения на экране не сохранены.
          </p>
        )}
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
                  disabled={!cameras.length || busy}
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
