/**
 * @file page.tsx
 * @brief Камеры дома в локальном хабе и в облачном портале.
 */
import type { ComponentChildren, ComponentType, VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CameraDiscoveryCandidate, CameraView } from '../../../../shared/cameras.js';
import { api } from '../../api';
import { Icon } from '../../icons';
import { canConfigure, portal } from '../../portal';
import { CameraDiscovery } from './discovery';
import { CameraMonitor } from './monitor';
import { CameraPreview, captureCameraPhoto } from './photo';
import { CameraSettingsForm, type CameraSettingsFormProps } from './settings';
import { createSnapshotQueue } from './snapshot-queue';
import { CameraVideoDialog } from './video';
import './styles.css';

/** @brief Home supplies a paged grid and dialogs. All clients share capture, status and editing logic. */
interface CameraLayout {
  Grid: ComponentType<{ class: string; children: VNode[] }>;
  Settings: ComponentType<CameraSettingsFormProps>;
  Discovery: ComponentType<Parameters<typeof CameraDiscovery>[0] & { onClose: () => void }>;
}

/** @brief Встраивает форму добавления камеры в текущую страницу. */
function InlineAdd(props: CameraSettingsFormProps) {
  return (
    <article class="panel camera-card camera-add-card">
      <h2>Новая камера</h2>
      <CameraSettingsForm {...props} />
    </article>
  );
}

/** @brief Показывает превью, состояние записи и действия для одной камеры. */
function CameraCard({
  camera,
  compact,
  captureQueue,
  refreshVersion,
  showVideo,
  showArchive,
  onSaved,
  onDeleted,
  layout,
}: {
  camera: CameraView;
  compact: boolean;
  captureQueue: ReturnType<typeof createSnapshotQueue>;
  refreshVersion: number;
  showVideo: (trigger: HTMLButtonElement) => void;
  showArchive: (trigger: HTMLButtonElement) => void;
  onSaved: (camera: CameraView) => void;
  onDeleted: (cleanupPending: boolean) => void;
  layout?: CameraLayout;
}) {
  const [saved, setSaved] = useState(false);
  // Only a full save resets the connection draft and refreshes the preview.
  const [formVersion, setFormVersion] = useState(0);
  const Settings = layout?.Settings ?? CameraSettingsForm;

  const editor = !compact && canConfigure && camera.settings && (
    <Settings
      key={layout ? undefined : formVersion}
      camera={camera}
      onFolderSaved={(result) => {
        onSaved(result);
        setSaved(false);
      }}
      onSaved={(result) => {
        onSaved(result);
        setFormVersion((current) => current + 1);
        setSaved(true);
      }}
      onDeleted={onDeleted}
    />
  );

  /** @brief Обновляет снимок камеры по запросу пользователя. */
  function capture(signal: AbortSignal, channel?: string) {
    return captureQueue(camera.settings?.host ?? camera.id, signal, () =>
      captureCameraPhoto(camera.id, signal, channel),
    );
  }

  return (
    <article class="panel camera-card" data-camera-card={camera.id}>
      {!compact && (
        <header class="camera-card-heading">
          <span>
            <Icon name="camera" />
          </span>
          <h2 title={layout ? camera.name : undefined}>{camera.name}</h2>
          {layout && editor}
        </header>
      )}
      <CameraPreview
        key={formVersion}
        id={camera.id}
        name={camera.name}
        compact={compact}
        recording={camera.recordingStatus?.state === 'recording'}
        capture={capture}
        refreshVersion={refreshVersion}
        showVideo={showVideo}
        showArchive={showArchive}
      />
      {!layout && editor && (
        <details
          class="camera-settings"
          data-camera-settings
          onToggle={(event) => {
            if (!event.currentTarget.open) setSaved(false);
          }}
        >
          <summary>
            <Icon name="settings" />
            Настройки камеры
            <span class="camera-settings-marker" aria-hidden="true" />
          </summary>
          {editor}
          {saved && (
            <p class="camera-saved" role="status">
              Настройки сохранены
            </p>
          )}
        </details>
      )}
    </article>
  );
}

/** @brief Объединяет поиск, просмотр, настройку и запись камер дома. */
export function CamerasPage({
  compact = false,
  homePicker,
  layout,
}: {
  compact?: boolean;
  homePicker?: ComponentChildren;
  layout?: CameraLayout;
}) {
  const [cameras, setCameras] = useState<CameraView[] | null>(null);
  const [adding, setAdding] = useState<{ prefill?: CameraDiscoveryCandidate } | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [monitor, setMonitor] = useState(false);
  const [captureQueue] = useState(() => createSnapshotQueue(portal ? 1 : 2));
  const [video, setVideo] = useState<{
    camera: CameraView;
    trigger: HTMLButtonElement;
    archive?: boolean;
  } | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const monitorButton = useRef<HTMLButtonElement>(null);
  const videoReleases = useRef(new Map<string, { current: Promise<void> }>());
  const cameraEdits = useRef(0);
  const hasCameras = Boolean(cameras?.length);

  /** @brief Отслеживает завершение предыдущего сеанса видео для той же камеры. */
  function videoReleaseFor(id: string) {
    let ref = videoReleases.current.get(id);
    if (!ref) {
      ref = { current: Promise.resolve() };
      videoReleases.current.set(id, ref);
    }
    return ref;
  }

  useEffect(() => {
    const request = new AbortController();
    api<{ cameras: CameraView[] }>('/cameras', { signal: request.signal })
      .then(({ cameras }) => {
        if (!request.signal.aborted) setCameras(cameras);
      })
      .catch((reason) => {
        if (!request.signal.aborted)
          setError(reason instanceof Error ? reason.message : 'Не удалось получить список камер.');
      });
    return () => request.abort();
  }, [reload]);

  useEffect(() => {
    if (!hasCameras) return;
    const request = new AbortController();
    let timer: number;

    /** @brief Запрашивает актуальные сведения о записи камер. */
    async function refreshRecordingStatus() {
      if (!document.hidden) {
        const before = cameraEdits.current;
        const result = await api<{ cameras: CameraView[] }>('/cameras', {
          signal: request.signal,
        }).catch(() => undefined);
        if (request.signal.aborted) return;
        const latest = new Map(result?.cameras.map((camera) => [camera.id, camera]));
        setCameras((current) => {
          // После переноса на другой хаб ревизии могут уменьшиться. Отбрасываем
          // только опрос, начатый до локального сохранения.
          if (before !== cameraEdits.current) return current;
          let changed = false;
          const next = current?.map((camera) => {
            const updated = latest.get(camera.id);
            const status = updated?.recordingStatus;
            const previous = camera.recordingStatus;
            if (
              status?.state === previous?.state &&
              status?.lastRecordedAt === previous?.lastRecordedAt &&
              status?.error === previous?.error
            )
              return camera;
            changed = true;
            return { ...camera, recordingStatus: status };
          });
          return changed && next ? next : current;
        });
      }
      timer = window.setTimeout(() => void refreshRecordingStatus(), 3000);
    }

    timer = window.setTimeout(() => void refreshRecordingStatus(), 3000);
    return () => {
      request.abort();
      window.clearTimeout(timer);
    };
  }, [hasCameras]);

  /** @brief Закрывает форму и возвращает фокус кнопке добавления камеры. */
  function closeAdd() {
    setAdding(null);
    addButton.current?.focus();
  }

  const Heading = compact ? 'h2' : 'h1';
  const Grid = layout?.Grid ?? 'div';
  const Discovery = layout?.Discovery ?? CameraDiscovery;
  const Add = layout?.Settings ?? InlineAdd;

  return (
    <section
      class={`cameras-page${compact ? ' cameras-pult' : ''}`}
      aria-label="Камеры"
      data-cameras
      data-pult-cameras={compact || undefined}
    >
      <header class={compact ? 'cameras-heading pult-section-heading' : 'cameras-heading'}>
        <Heading>Камеры</Heading>
        {homePicker}
        {cameras && (
          <div class="cameras-heading-actions">
            {!compact && (
              <button
                type="button"
                class="button secondary"
                ref={monitorButton}
                aria-haspopup="dialog"
                onClick={() => setMonitor(true)}
                data-camera-monitor
              >
                <Icon name="monitor" />
                Монитор
              </button>
            )}
            {cameras.length > 0 && (
              <button
                type="button"
                class="button secondary"
                onClick={() => setRefreshVersion((value) => value + 1)}
                data-camera-refresh-all
              >
                <Icon name="refresh" />
                Обновить все снимки
              </button>
            )}
            {!compact && canConfigure && (
              <>
                <button
                  type="button"
                  class="button secondary"
                  aria-expanded={discovering}
                  aria-haspopup={layout && 'dialog'}
                  onClick={() => setDiscovering((value) => !value)}
                  data-camera-discover
                >
                  <Icon name="search" />
                  Найти камеры
                </button>
                <button
                  type="button"
                  class="button"
                  ref={addButton}
                  aria-expanded={Boolean(adding)}
                  aria-haspopup={layout && 'dialog'}
                  onClick={() => setAdding((value) => (value ? null : {}))}
                  data-camera-add
                >
                  Добавить камеру
                </button>
              </>
            )}
          </div>
        )}
      </header>
      {notice && (
        <p class="cameras-loading" role="status">
          {notice}
        </p>
      )}
      {error ? (
        <div class="panel cameras-empty">
          <p class="camera-error" role="alert">
            {error}
          </p>
          <button
            type="button"
            class="button secondary"
            onClick={() => {
              setError('');
              setReload((value) => value + 1);
            }}
          >
            <Icon name="refresh" />
            Повторить
          </button>
        </div>
      ) : !cameras ? (
        <p class="cameras-loading" role="status">
          Загружаем камеры…
        </p>
      ) : (
        <>
          {discovering && (
            <Discovery
              onClose={() => setDiscovering(false)}
              choose={(prefill) => {
                setAdding({ prefill });
                setDiscovering(false);
              }}
            />
          )}
          {adding && (
            <Add
              key={adding.prefill?.host ?? 'manual'}
              prefill={adding.prefill}
              onCancel={closeAdd}
              onSaved={(camera) => {
                cameraEdits.current++;
                setCameras((current) => [...(current ?? []), camera]);
                closeAdd();
              }}
            />
          )}
          {cameras.length ? (
            <Grid class="camera-card-grid">
              {cameras.map((camera) => (
                <CameraCard
                  key={camera.id}
                  camera={camera}
                  compact={compact}
                  layout={layout}
                  refreshVersion={refreshVersion}
                  captureQueue={captureQueue}
                  showVideo={(trigger) => setVideo({ camera, trigger })}
                  showArchive={(trigger) => setVideo({ camera, trigger, archive: true })}
                  onSaved={(saved) => {
                    cameraEdits.current++;
                    setCameras(
                      (current) => current?.map((row) => (row.id === saved.id ? saved : row)) ?? [],
                    );
                  }}
                  onDeleted={(cleanupPending) => {
                    cameraEdits.current++;
                    if (cleanupPending)
                      setNotice('Камера удалена. Хаб повторит очистку её архива.');
                    setCameras((current) => current?.filter((row) => row.id !== camera.id) ?? []);
                  }}
                />
              ))}
            </Grid>
          ) : (
            !adding &&
            !discovering && (
              <div class="panel cameras-empty">
                <Icon name="camera" />
                <p>Камер пока нет.</p>
              </div>
            )
          )}
        </>
      )}
      {monitor && cameras && (
        <CameraMonitor
          cameras={cameras}
          videoReleaseFor={videoReleaseFor}
          close={() => {
            setMonitor(false);
            monitorButton.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {video && (
        <CameraVideoDialog
          key={video.camera.id}
          id={video.camera.id}
          name={video.camera.name}
          archive={video.archive}
          recordingStatus={
            cameras?.find((camera) => camera.id === video.camera.id)?.recordingStatus
          }
          videoRelease={videoReleaseFor(video.camera.id)}
          close={() => {
            setVideo(null);
            video.trigger.focus({ preventScroll: true });
          }}
        />
      )}
    </section>
  );
}
