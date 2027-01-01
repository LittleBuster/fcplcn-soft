/**
 * @file photo.tsx
 * @brief Получение и просмотр отдельного снимка камеры.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { MAX_CAMERA_JPEG_BYTES, type CameraSnapshot } from '../../../../shared/cameras.js';
import { api } from '../../api';
import { Icon } from '../../icons';
import { CameraMediaDialog } from './media-dialog';
import { CameraProfileSelect } from './profile-select';

const maxEncodedJpegLength = 4 * Math.ceil(MAX_CAMERA_JPEG_BYTES / 3);

export interface CameraPhoto {
  src: string;
  capturedAt: string;
}

type Capture = (signal: AbortSignal, channel?: string) => Promise<CameraPhoto>;

/** @brief Запрашивает отдельный кадр через хаб. */
export async function captureCameraPhoto(
  id: string,
  signal: AbortSignal,
  channel?: string,
): Promise<CameraPhoto> {
  const query = channel === undefined ? '' : `?channel=${encodeURIComponent(channel)}`;
  const snapshot = await api<CameraSnapshot>(
    `/cameras/${encodeURIComponent(id)}/snapshot${query}`,
    {
      signal,
    },
  );
  const jpeg = snapshot?.jpeg;
  if (
    typeof jpeg !== 'string' ||
    !jpeg.startsWith('/9j/') ||
    jpeg.length > maxEncodedJpegLength ||
    typeof snapshot.capturedAt !== 'string'
  )
    throw new Error('Хаб вернул некорректный снимок.');
  return { src: `data:image/jpeg;base64,${jpeg}`, capturedAt: snapshot.capturedAt };
}

interface CameraPreviewProps {
  id: string;
  name: string;
  compact: boolean;
  recording: boolean;
  refreshVersion: number;
  capture: Capture;
  showVideo: (trigger: HTMLButtonElement) => void;
  showArchive: (trigger: HTMLButtonElement) => void;
}

/** @brief Показывает увеличенный снимок и время его получения. */
export function PhotoDialog({
  id,
  name,
  initialPhoto,
  capture,
  close,
}: {
  id: string;
  name: string;
  initialPhoto?: CameraPhoto;
  capture?: Capture;
  close: () => void;
}) {
  const [channel, setChannel] = useState<string>();
  const {
    photo = initialPhoto,
    busy,
    error,
    refresh,
  } = useCameraPhoto(capture ?? ((signal, channel) => captureCameraPhoto(id, signal, channel)));
  const [dimensions, setDimensions] = useState<{ src: string; resolution: string }>();
  const [firstAttemptFinished, setFirstAttemptFinished] = useState(false);
  useEffect(() => {
    if (initialPhoto) return;
    let active = true;
    void refresh().then(() => {
      if (active) setFirstAttemptFinished(true);
    });
    return () => {
      active = false;
    };
  }, []);
  const loading = busy || (!initialPhoto && !firstAttemptFinished);
  return (
    <CameraMediaDialog
      name={name}
      close={close}
      actions={
        (initialPhoto || firstAttemptFinished) && (
          <CameraProfileSelect
            id={id}
            channel={channel}
            busy={loading}
            onChange={(next) => {
              setChannel(next);
              void refresh(next);
            }}
          />
        )
      }
    >
      <button
        type="button"
        class="camera-photo-full"
        onClick={() => {
          if (!loading) void refresh(channel);
        }}
        aria-label={!photo && !loading ? 'Повторить съёмку' : 'Обновить снимок'}
        aria-busy={loading}
        aria-disabled={loading}
        data-camera-full-photo
      >
        {photo ? (
          <img
            key={photo.capturedAt}
            src={photo.src}
            alt=""
            draggable={false}
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              setDimensions({
                src: photo.src,
                resolution: `${naturalWidth} × ${naturalHeight}`,
              });
            }}
          />
        ) : (
          <span class="camera-thumbnail-placeholder" aria-hidden="true">
            <Icon name="camera" />
            {!loading && <span>Повторить съёмку</span>}
          </span>
        )}
      </button>
      <div class="camera-photo-footer">
        <span aria-live="polite">
          {loading ? 'Получаем снимок…' : photo && 'Нажмите на фото, чтобы обновить'}
        </span>
        {dimensions && dimensions.src === photo?.src && (
          <span>Разрешение {dimensions.resolution}</span>
        )}
        {photo && <PhotoTime capturedAt={photo.capturedAt} />}
        {error && (
          <span class="camera-error" role="alert">
            {error}
          </span>
        )}
      </div>
    </CameraMediaDialog>
  );
}

/** @brief Форматирует время получения кадра для подписи снимка. */
function PhotoTime({ capturedAt }: Pick<CameraPhoto, 'capturedAt'>) {
  const date = new Date(capturedAt);
  if (!Number.isFinite(date.getTime())) return null;
  return (
    <time dateTime={capturedAt}>
      {date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
    </time>
  );
}

/** @brief Управляет запросом снимка и временем жизни его локального URL. */
function useCameraPhoto(capture: Capture) {
  const [photo, setPhoto] = useState<CameraPhoto>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  /** @brief Запрашивает новый кадр для текущей камеры. */
  async function refresh(channel?: string) {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError('');
    try {
      const next = await capture(request.signal, channel);
      if (!request.signal.aborted) setPhoto(next);
    } catch (reason) {
      if (!request.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Не удалось получить снимок.');
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }
  return { photo, busy, error, refresh };
}

/** @brief Показывает доступный снимок или состояние его загрузки. */
export function CameraPreview({
  id,
  name,
  compact,
  recording,
  capture,
  refreshVersion,
  showVideo,
  showArchive,
}: CameraPreviewProps) {
  const { photo, busy, error, refresh } = useCameraPhoto(capture);
  const [expanded, setExpanded] = useState(false);
  const thumbnail = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    void refresh();
  }, [refreshVersion]);

  return (
    <div class="camera-preview">
      <button
        type="button"
        class="camera-thumbnail"
        ref={thumbnail}
        aria-label={`${photo ? 'Открыть' : 'Получить'} снимок камеры ${name}${recording ? '. Идёт запись' : ''}`}
        aria-haspopup={photo ? 'dialog' : undefined}
        aria-busy={busy}
        aria-disabled={!photo && busy}
        onClick={() => (photo ? setExpanded(true) : void refresh())}
        data-camera-thumbnail
      >
        {photo ? (
          <img src={photo.src} alt="" draggable={false} />
        ) : (
          <span class="camera-thumbnail-placeholder">
            <Icon name="camera" />
            <span>{busy ? 'Получаем снимок…' : 'Получить снимок'}</span>
          </span>
        )}
        {recording && (
          <span class="camera-rec-indicator" data-camera-rec title="Идёт запись">
            REC
          </span>
        )}
        {compact && <strong class="camera-thumbnail-name">{name}</strong>}
      </button>
      <div class="camera-preview-actions">
        <div class="camera-preview-video-actions">
          <button
            type="button"
            class="button secondary small"
            aria-haspopup="dialog"
            onClick={(event) => showVideo(event.currentTarget)}
            data-camera-video
          >
            <Icon name="camera" />
            Смотреть видео
          </button>
          <button
            type="button"
            class="button secondary small"
            aria-haspopup="dialog"
            onClick={(event) => showArchive(event.currentTarget)}
            data-camera-archive
          >
            <Icon name="clock" />
            Архив
          </button>
        </div>
        {photo && (
          <div class="camera-preview-photo-actions">
            <PhotoTime capturedAt={photo.capturedAt} />
            <button
              type="button"
              class="button secondary small"
              disabled={busy}
              onClick={() => void refresh()}
              aria-label={`Обновить снимок камеры ${name}`}
              data-camera-refresh
            >
              <Icon name="refresh" />
              {busy ? 'Обновляем…' : 'Обновить'}
            </button>
          </div>
        )}
      </div>
      {error && !expanded && (
        <p class="camera-error" role="alert">
          {error}
        </p>
      )}
      {photo && expanded && (
        <PhotoDialog
          id={id}
          name={name}
          initialPhoto={photo}
          capture={capture}
          close={() => {
            setExpanded(false);
            thumbnail.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </div>
  );
}
