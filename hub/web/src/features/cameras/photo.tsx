/** @file Получение и просмотр отдельного снимка камеры. */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CameraQuality } from '../../../../shared/cameras.js';
import { Icon } from '../../icons';
import { CameraMediaDialog } from './media-dialog';

export interface CameraPhoto {
  src: string;
  capturedAt: string;
}

type Capture = (signal: AbortSignal, quality?: CameraQuality) => Promise<CameraPhoto>;

interface CameraPreviewProps {
  name: string;
  compact: boolean;
  refreshVersion: number;
  capture: Capture;
  showVideo: (trigger: HTMLButtonElement) => void;
}

function PhotoDialog({
  name,
  initialPhoto,
  capture,
  close,
}: {
  name: string;
  initialPhoto: CameraPhoto;
  capture: Capture;
  close: () => void;
}) {
  const [quality, setQuality] = useState<CameraQuality>('high');
  const { photo = initialPhoto, busy, error, refresh } = useCameraPhoto(capture);
  const [dimensions, setDimensions] = useState<{ src: string; resolution: string }>();
  return (
    <CameraMediaDialog
      name={name}
      close={close}
      quality={quality}
      qualityLabel="Качество фото"
      qualityDisabled={busy}
      changeQuality={(next) => {
        setQuality(next);
        void refresh(next);
      }}
    >
      <button
        type="button"
        class="camera-photo-full"
        onClick={() => void refresh(quality)}
        aria-label="Обновить снимок"
        aria-busy={busy}
        aria-disabled={busy}
        data-camera-full-photo
      >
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
      </button>
      <div class="camera-photo-footer">
        <span aria-live="polite">
          {busy ? 'Получаем снимок…' : 'Нажмите на фото, чтобы обновить'}
        </span>
        {dimensions?.src === photo.src && (
          <span>Разрешение {dimensions.resolution}</span>
        )}
        <PhotoTime capturedAt={photo.capturedAt} />
        {error && (
          <span class="camera-error" role="alert">
            {error}
          </span>
        )}
      </div>
    </CameraMediaDialog>
  );
}

function PhotoTime({ capturedAt }: Pick<CameraPhoto, 'capturedAt'>) {
  const date = new Date(capturedAt);
  if (!Number.isFinite(date.getTime())) return null;
  return (
    <time dateTime={capturedAt}>
      {date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
    </time>
  );
}

function useCameraPhoto(capture: Capture) {
  const [photo, setPhoto] = useState<CameraPhoto>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function refresh(quality?: CameraQuality) {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError('');
    try {
      const next = await capture(request.signal, quality);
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

export function CameraPreview({
  name,
  compact,
  capture,
  refreshVersion,
  showVideo,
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
        aria-label={photo ? `Открыть снимок камеры ${name}` : `Получить снимок камеры ${name}`}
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
            <Icon name="image" />
            <span>{busy ? 'Получаем снимок…' : 'Получить снимок'}</span>
          </span>
        )}
        {compact && <strong class="camera-thumbnail-name">{name}</strong>}
      </button>
      <div class="camera-preview-actions">
        <button
          type="button"
          class="button secondary small"
          aria-haspopup="dialog"
          onClick={(event) => showVideo(event.currentTarget)}
          data-camera-video
        >
          <Icon name="movie" />
          Смотреть видео
        </button>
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
