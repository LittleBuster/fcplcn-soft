/** @file Воспроизведение HLS только после явного запроса пользователя. */
import type Hls from 'hls.js';
import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CameraQuality } from '../../../../shared/cameras.js';
import { api, jsonBody } from '../../api';
import { apiBase } from '../../portal';
import { CameraMediaDialog } from './media-dialog';

type VideoState = { kind: 'starting' | 'ready' } | { kind: 'error'; message: string };
const hlsType = 'application/vnd.apple.mpegurl';
const hevc4kType = 'video/mp4; codecs="hvc1.1.6.L153.B0"';

const streamPath = (id: string) => `/camera-streams/${encodeURIComponent(id)}`;

function stopStream(id: string) {
  return api(streamPath(id), { method: 'DELETE', ...jsonBody({}), keepalive: true }).catch(
    () => undefined,
  );
}

export function CameraVideoDialog({
  id,
  name,
  videoRelease,
  close,
}: {
  id: string;
  name: string;
  videoRelease: RefObject<Promise<void>>;
  close: () => void;
}) {
  const media = useRef<HTMLVideoElement>(null);
  const [quality, setQuality] = useState<CameraQuality>('high');
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<VideoState>({ kind: 'starting' });
  const [resolution, setResolution] = useState('');

  useEffect(() => {
    const video = media.current!;
    const status = new AbortController();
    const previousRelease = videoRelease.current;
    let player: Hls | undefined;
    let starting: Promise<string> | undefined;
    let deadline: number | undefined;

    function updateResolution() {
      const { videoWidth, videoHeight } = video;
      if (videoWidth && videoHeight) setResolution(`${videoWidth} × ${videoHeight}`);
    }

    function ready() {
      if (status.signal.aborted) return;
      window.clearTimeout(deadline);
      updateResolution();
      setState({ kind: 'ready' });
    }

    function release() {
      if (status.signal.aborted) return;
      status.abort();
      window.clearTimeout(deadline);
      video.removeEventListener('canplay', ready);
      video.removeEventListener('resize', updateResolution);
      video.removeEventListener('error', mediaError);
      player?.destroy();
      video.pause();
      video.removeAttribute('src');
      video.load();
      // Wait for this start to return the stream ID even when it outlives the dialog.
      videoRelease.current = previousRelease.then(async () => {
        const streamId = await starting?.catch(() => undefined);
        if (streamId) await stopStream(streamId);
      });
    }

    function fail(message: string) {
      if (status.signal.aborted) return;
      setState({ kind: 'error', message });
      release();
    }

    function mediaError() {
      fail('Браузер потерял видеопоток камеры.');
    }

    async function connect() {
      await previousRelease;
      if (status.signal.aborted) return;
      const native = Boolean(video.canPlayType(hlsType));
      const HlsPlayer = (await import('hls.js')).default;
      if (status.signal.aborted) return;
      const useHls = HlsPlayer.isSupported();
      if (!native && !useHls) throw new Error('В этом браузере недоступно воспроизведение HLS.');
      // HEVC in MPEG-TS uses hls.js for transmuxing before playback through MediaSource.
      const allowHevc = useHls && HlsPlayer.getMediaSource()?.isTypeSupported(hevc4kType);

      starting = api<{ id: string }>(`/cameras/${encodeURIComponent(id)}/stream`, {
        method: 'POST',
        ...jsonBody({ quality, ...(allowHevc ? { allowHevc } : {}) }),
      }).then((started) => {
        if (typeof started?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(started.id))
          throw new Error('Хаб вернул некорректный идентификатор видеопотока.');
        return started.id;
      });
      const streamId = await starting;
      if (status.signal.aborted) return;
      const route = streamPath(streamId);
      deadline = window.setTimeout(
        () => fail('Камера не начала передавать видео вовремя.'),
        25_000,
      );
      while (!status.signal.aborted) {
        const reply = await api<{ ready: boolean }>(`${route}/status`, { signal: status.signal });
        if (reply.ready) break;
        await new Promise((resolve) => window.setTimeout(resolve, 600));
      }
      if (status.signal.aborted) return;

      const url = `${apiBase}${route}/index.m3u8`;
      video.addEventListener('canplay', ready);
      video.addEventListener('resize', updateResolution);
      video.addEventListener('error', mediaError);
      if (useHls) {
        player = new HlsPlayer({
          enableWorker: false,
          preferManagedMediaSource: true,
          backBufferLength: 10,
        });
        player.on(HlsPlayer.Events.ERROR, (_event, data) => {
          if (data.fatal) fail('Не удалось воспроизвести видеопоток камеры.');
        });
        player.loadSource(url);
        player.attachMedia(video);
      } else {
        video.src = url;
      }
    }

    void connect().catch((reason) => {
      fail(reason instanceof Error ? reason.message : 'Не удалось открыть видеопоток.');
    });
    return release;
  }, [attempt, id, quality, videoRelease]);

  return (
    <CameraMediaDialog
      name={name}
      close={close}
      quality={quality}
      qualityLabel="Качество видео"
      changeQuality={(next) => {
        if (next === quality) return;
        setResolution('');
        setState({ kind: 'starting' });
        setQuality(next);
      }}
    >
      <div class="camera-video-player" data-camera-video-state={state.kind}>
        <video
          ref={media}
          aria-label={`Видео с камеры ${name}`}
          controls
          autoPlay
          playsInline
          muted
        />
        {state.kind === 'starting' && (
          <div class="camera-video-status" role="status">
            Подключаем видео…
          </div>
        )}
        {state.kind === 'error' && (
          <div class="camera-video-status">
            <p class="camera-error" role="alert">
              {state.message}
            </p>
            <button
              type="button"
              class="button secondary"
              onClick={() => {
                setResolution('');
                setState({ kind: 'starting' });
                setAttempt((value) => value + 1);
              }}
            >
              Повторить
            </button>
          </div>
        )}
      </div>
      {state.kind === 'ready' && resolution && (
        <div class="camera-video-resolution">Разрешение {resolution}</div>
      )}
    </CameraMediaDialog>
  );
}
