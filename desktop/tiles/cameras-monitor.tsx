/**
 * @file cameras-monitor.tsx
 * @brief Monitor layout and multi-home camera selection.
 */
/** Independent windows retain local mixed-home grids. Never write these assignments to a hub. */
import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '../../hub/web/src/icons';
import {
  monitorLayouts,
  monitorLayout,
  type CameraView,
  type MonitorView,
  type MonitorSettings,
} from '../../hub/shared/cameras';
import { CameraMonitorVideo } from '../../hub/web/src/features/cameras/video';
import { openMonitor, requestCamera, viewer } from './camera-bridge';
import {
  assign,
  cameraKey,
  readGrid,
  storageKey,
  type Choice,
  type MonitorContext,
} from './cameras-model';
import { useArchive, ArchiveControls, ArchiveVideo } from './cameras-archive';

/** @brief Scope camera requests to the selected home. */
export function transportFor(home: string) {
  return {
    base: 'fcplcn-camera://' + home,
    request: <T,>(route: string, options?: RequestInit) => requestCamera<T>(home, route, options),
  };
}

/** @brief Build the initial layout of a camera monitor. */
function initialGrid(context: MonitorContext) {
  let raw = null;
  try {
    raw = localStorage.getItem(storageKey(context));
  } catch {
    // A window can still operate with local storage disabled.
  }
  return readGrid(raw, context);
}

/** Import the corresponding saved hub layout the first time a window opens. */
async function homeGrid(
  context: MonitorContext,
  cameras: Choice[],
  signal: AbortSignal,
): Promise<MonitorSettings> {
  const view = await requestCamera<MonitorView>(context.homeId, '/cameras/monitor', {
    signal,
  }).catch(() => undefined);
  const preset = view?.screens.find((screen) => screen.screen === context.screenId);
  if (preset && monitorLayout(preset.layout))
    return {
      layout: preset.layout,
      cameras: preset.cameras.map((id) => (id ? cameraKey(context.homeId, id) : '')),
    };
  return {
    layout: cameras.length === 1 ? '1' : '4',
    cameras: cameras.slice(0, 9).map(({ key }) => key),
  };
}

/** @brief Follow changes in the available camera list. */
function useCatalog(initial: MonitorContext) {
  const [context, setContext] = useState(initial);
  const [grid, setGrid] = useState(() => initialGrid(initial));
  const gridRef = useRef(grid);
  gridRef.current = grid;
  const [catalog, setCatalog] = useState<Record<string, Choice[]>>({});
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let current = false;
    async function refresh() {
      if (current || signal.aborted) return;
      current = true;
      setBusy(true);
      try {
        const next = !version && !timer ? initial : await viewer.api.monitorContext();
        if (signal.aborted) return;
        if (
          next.userId !== initial.userId ||
          next.origin !== initial.origin ||
          !next.homes.some(({ id }) => id === initial.homeId)
        ) {
          setCatalog({});
          viewer.expired();
          return;
        }
        setContext(next);
        setError('');
        const allowed = new Set(next.homes.map(({ id }) => id));
        setCatalog((old) =>
          Object.fromEntries(Object.entries(old).filter(([id]) => allowed.has(id))),
        );
        setUnavailable((previous) => previous.filter((id) => allowed.has(id)));
        const queue = [
          next.homeId,
          ...next.homes.filter(({ id }) => id !== next.homeId).map(({ id }) => id),
        ];
        async function load() {
          while (!signal.aborted && queue.length) {
            const home = queue.shift()!;
            try {
              const { cameras } = await requestCamera<{ cameras: CameraView[] }>(home, '/cameras', {
                signal,
              });
              if (signal.aborted) return;
              const options = cameras.map(({ id, name }) => ({
                key: cameraKey(home, id),
                home,
                id,
                name,
              }));
              setCatalog((old) => ({ ...old, [home]: options }));
              setUnavailable((old) => old.filter((id) => id !== home));
              if (!gridRef.current && home === next.homeId) {
                const defaults = await homeGrid(next, options, signal);
                if (!signal.aborted) setGrid((saved) => saved ?? defaults);
              }
            } catch {
              if (signal.aborted) return;
              setCatalog((old) => ({ ...old, [home]: [] }));
              setUnavailable((old) => [...old.filter((id) => id !== home), home]);
              if (home === next.homeId) setGrid((saved) => saved ?? { layout: '4', cameras: [] });
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, queue.length) }, load));
      } catch {
        if (signal.aborted) return;
        setCatalog({});
        setError('Не удалось проверить доступ к домам. Повторяем подключение…');
      } finally {
        if (!signal.aborted) {
          current = false;
          setBusy(false);
          timer = window.setTimeout(refresh, 30_000);
        }
      }
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [version]);

  function save(next: MonitorSettings) {
    setGrid(next);
    if (initial.cameraId) return;
    try {
      localStorage.setItem(storageKey(initial), JSON.stringify(next));
    } catch {
      viewer.notify('Не удалось сохранить раскладку на этом компьютере.', true);
    }
  }

  return {
    context,
    grid,
    save,
    busy,
    error,
    unavailable,
    catalog,
    refresh: () => setVersion((n) => n + 1),
  };
}

/** @brief Render a standalone multi-camera monitor. */
export function DetachedMonitor({
  initial,
  releases,
}: {
  initial: MonitorContext;
  releases: Map<string, { current: Promise<void> }>;
}) {
  const { context, grid, save, busy, error, unavailable, catalog, refresh } = useCatalog(initial);
  const frame = useRef<HTMLElement>(null);
  const transports = useRef(new Map<string, ReturnType<typeof transportFor>>());
  const [archive, setArchive] = useState(false);
  const cameras = context.homes.flatMap(({ id }) => catalog[id] ?? []);
  const tiles = grid
    ? Array.from({ length: monitorLayouts[grid.layout].slots }, (_, index) =>
        cameras.find((camera) => camera.key === grid.cameras[index]),
      )
    : [];
  const selected = tiles.filter((camera): camera is Choice => !!camera);
  const player = useArchive(archive, selected);

  async function move(display: number) {
    try {
      await viewer.api.moveMonitor(display);
      refresh();
    } catch {
      viewer.notify('Не удалось переместить окно. Проверьте подключение экрана.', true);
    }
  }

  return (
    <section
      class="camera-monitor-frame detached"
      ref={frame}
      onDblClick={() => {
        if (frame.current?.matches(':fullscreen')) void document.exitFullscreen();
      }}
    >
      <header class="camera-monitor-header">
        <h2>
          {initial.cameraId ? (
            <>
              <Icon name="alarm" />
              Тревога
            </>
          ) : (
            <>
              <Icon name="monitor" />
              Монитор {initial.screenId}
            </>
          )}
        </h2>
        <div class="camera-monitor-actions">
          <div class="monitor-modes" role="group" aria-label="Режим монитора">
            <button type="button" aria-pressed={!archive} onClick={() => setArchive(false)}>
              Эфир
            </button>
            <button type="button" aria-pressed={archive} onClick={() => setArchive(true)}>
              Архив
            </button>
          </div>
          {grid && (
            <select
              aria-label="Раскладка"
              value={grid.layout}
              onChange={(event) => {
                const layout = event.currentTarget.value;
                if (monitorLayout(layout)) save({ ...grid, layout });
              }}
            >
              {Object.entries(monitorLayouts).map(([id, value]) => (
                <option key={id} value={id}>
                  {value.label}
                </option>
              ))}
            </select>
          )}
          {context.displays.length > 1 && (
            <select
              aria-label="Переместить на экран"
              value={context.displayId}
              onChange={(event) => void move(Number(event.currentTarget.value))}
            >
              {context.displays.map(({ id, label }, index) => (
                <option key={id} value={id}>
                  {label || 'Экран ' + (index + 1)}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            class="button secondary small"
            title="Обновить список камер и экранов"
            aria-label="Обновить список камер и экранов"
            onClick={refresh}
            disabled={busy}
          >
            <Icon name="refresh" />
          </button>
          <button type="button" class="button secondary small" onClick={openMonitor}>
            <Icon name="monitor" />
            Новое окно
          </button>
          <button
            type="button"
            class="button secondary small"
            disabled={!document.fullscreenEnabled}
            title="Выход по Esc или двойному щелчку"
            onClick={() =>
              void frame.current
                ?.requestFullscreen()
                .catch(() => viewer.notify('Не удалось включить полноэкранный режим.', true))
            }
          >
            <Icon name="fullscreen" />
            На весь экран
          </button>
        </div>
      </header>
      {(error || unavailable.length > 0) && (
        <p class="camera-error" role="alert">
          {error ||
            'Нет связи · ' +
              context.homes
                .filter(({ id }) => unavailable.includes(id))
                .map(({ name }) => name)
                .join(', ')}
        </p>
      )}
      {archive && <ArchiveControls player={player} cameras={selected} />}
      {!grid ? (
        <p role="status">Загружаем раскладку…</p>
      ) : (
        <div class={'camera-monitor-grid camera-monitor-grid--' + grid.layout}>
          {tiles.map((camera, slot) => {
            let media;
            if (camera) {
              if (!releases.has(camera.key))
                releases.set(camera.key, { current: Promise.resolve() });
              if (!transports.current.has(camera.home))
                transports.current.set(camera.home, transportFor(camera.home));
              const properties = {
                id: camera.id,
                name: camera.name,
                videoRelease: releases.get(camera.key)!,
                transport: transports.current.get(camera.home)!,
              };
              media = archive ? (
                <ArchiveVideo key={camera.key} {...properties} track={camera.key} player={player} />
              ) : (
                <CameraMonitorVideo key={camera.key} {...properties} />
              );
            }
            return (
              <div key={slot} class="camera-monitor-tile" data-camera-monitor-tile={slot}>
                {media || (
                  <div class="camera-monitor-empty" role="status">
                    <Icon name="camera-off" />
                    {grid.cameras[slot] && <span>{busy ? 'Загрузка…' : 'Камера недоступна'}</span>}
                  </div>
                )}
                <select
                  aria-label={'Камера для плитки ' + (slot + 1)}
                  value={camera?.key ?? ''}
                  onChange={(event) => save(assign(grid, slot, event.currentTarget.value))}
                >
                  <option value="">Без камеры</option>
                  {context.homes.map(({ id, name }) =>
                    catalog[id]?.length ? (
                      <optgroup key={id} label={name}>
                        {catalog[id].map((choice) => (
                          <option key={choice.key} value={choice.key}>
                            {name} · {choice.name}
                          </option>
                        ))}
                      </optgroup>
                    ) : null,
                  )}
                </select>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
