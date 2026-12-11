/** @file Камеры дома в локальном хабе и в облачном портале. */
import { useEffect, useRef, useState } from 'preact/hooks';
import { MAX_CAMERA_JPEG_BYTES } from '../../../../shared/cameras.js';
import type {
  CameraDiscoveryCandidate,
  CameraQuality,
  CameraSnapshot,
  CameraView,
} from '../../../../shared/cameras.js';
import { api } from '../../api';
import { Icon } from '../../icons';
import { canConfigure, portal } from '../../portal';
import { CameraDiscovery } from './discovery';
import { CameraPreview } from './photo';
import { CameraSettingsForm } from './settings';
import { createSnapshotQueue } from './snapshot-queue';
import { CameraVideoDialog } from './video';
import './styles.css';

const maxEncodedJpegLength = 4 * Math.ceil(MAX_CAMERA_JPEG_BYTES / 3);

function CameraCard({
  camera,
  compact,
  captureQueue,
  refreshVersion,
  showVideo,
  onSaved,
  onDeleted,
}: {
  camera: CameraView;
  compact: boolean;
  captureQueue: ReturnType<typeof createSnapshotQueue>;
  refreshVersion: number;
  showVideo: (trigger: HTMLButtonElement) => void;
  onSaved: (camera: CameraView) => void;
  onDeleted: () => void;
}) {
  const [saved, setSaved] = useState(false);

  function capture(signal: AbortSignal, quality?: CameraQuality) {
    return captureQueue(camera.settings?.host ?? camera.id, signal, async () => {
      const query = quality ? `?quality=${quality}` : '';
      const snapshot = await api<CameraSnapshot>(
        `/cameras/${encodeURIComponent(camera.id)}/snapshot${query}`,
        { signal },
      );
      const jpeg = snapshot?.jpeg;
      if (
        typeof jpeg !== 'string' ||
        !jpeg.startsWith('/9j/') ||
        jpeg.length > maxEncodedJpegLength
      )
        throw new Error('Хаб вернул некорректный снимок.');
      return { src: `data:image/jpeg;base64,${jpeg}`, capturedAt: snapshot.capturedAt };
    });
  }

  return (
    <article class="panel camera-card" data-camera-card={camera.id}>
      {!compact && (
        <header class="camera-card-heading">
          <span>
            <Icon name="camera" />
          </span>
          <h2>{camera.name}</h2>
        </header>
      )}
      <CameraPreview
        key={camera.revision}
        name={camera.name}
        compact={compact}
        capture={capture}
        refreshVersion={refreshVersion}
        showVideo={showVideo}
      />
      {!compact && canConfigure && camera.settings && (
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
          <CameraSettingsForm
            key={camera.revision}
            camera={camera}
            onSaved={(result) => {
              onSaved(result);
              setSaved(true);
            }}
            onDeleted={onDeleted}
          />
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

export function CamerasPage({ compact = false }: { compact?: boolean }) {
  const [cameras, setCameras] = useState<CameraView[] | null>(null);
  const [adding, setAdding] = useState<{ prefill?: CameraDiscoveryCandidate } | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [captureQueue] = useState(() => createSnapshotQueue(portal ? 1 : 2));
  const [video, setVideo] = useState<{ camera: CameraView; trigger: HTMLButtonElement } | null>(
    null,
  );
  const addButton = useRef<HTMLButtonElement>(null);
  const videoRelease = useRef<Promise<void>>(Promise.resolve());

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

  function closeAdd() {
    setAdding(null);
    addButton.current?.focus();
  }

  const Heading = compact ? 'h2' : 'h1';

  return (
    <section
      class={`cameras-page${compact ? ' cameras-pult' : ''}`}
      aria-label="Камеры"
      data-cameras
      data-pult-cameras={compact || undefined}
    >
      <header class={compact ? 'cameras-heading pult-section-heading' : 'cameras-heading'}>
        <Heading>Камеры</Heading>
        {cameras && (
          <div class="cameras-heading-actions">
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
            <CameraDiscovery
              choose={(prefill) => {
                setAdding({ prefill });
                setDiscovering(false);
              }}
            />
          )}
          {adding && (
            <article class="panel camera-card camera-add-card">
              <h2>Новая камера</h2>
              <CameraSettingsForm
                key={adding.prefill?.host ?? 'manual'}
                prefill={adding.prefill}
                onCancel={closeAdd}
                onSaved={(camera) => {
                  setCameras((current) => [...(current ?? []), camera]);
                  closeAdd();
                }}
              />
            </article>
          )}
          {cameras.length ? (
            <div class="camera-card-grid">
              {cameras.map((camera) => (
                <CameraCard
                  key={camera.id}
                  camera={camera}
                  compact={compact}
                  refreshVersion={refreshVersion}
                  captureQueue={captureQueue}
                  showVideo={(trigger) => setVideo({ camera, trigger })}
                  onSaved={(saved) =>
                    setCameras(
                      (current) => current?.map((row) => (row.id === saved.id ? saved : row)) ?? [],
                    )
                  }
                  onDeleted={() =>
                    setCameras((current) => current?.filter((row) => row.id !== camera.id) ?? [])
                  }
                />
              ))}
            </div>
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
      {video && (
        <CameraVideoDialog
          key={video.camera.id}
          id={video.camera.id}
          name={video.camera.name}
          videoRelease={videoRelease}
          close={() => {
            setVideo(null);
            video.trigger.focus({ preventScroll: true });
          }}
        />
      )}
    </section>
  );
}
