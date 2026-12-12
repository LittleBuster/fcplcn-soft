/** @file Воспроизведение HLS только после явного запроса пользователя. */
import type Hls from 'hls.js';
import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CameraRecordingStatus } from '../../../../shared/cameras.js';
import { api, ApiError, jsonBody } from '../../api';
import { apiBase } from '../../portal';
import { CameraMediaDialog } from './media-dialog';
import { archivePlaybackTime, CameraArchiveTimeline } from './archive-timeline';
import { CameraProfileSelect } from './profile-select';

type VideoState =
  { kind: 'starting' | 'reconnecting' | 'ready' } | { kind: 'error'; message: string };
const hlsType = 'application/vnd.apple.mpegurl';
const hevc4kType = 'video/mp4; codecs="hvc1.1.6.L153.B0"';
const reconnectDelays = [1000, 2000, 4000, 8000, 15_000, 30_000];
const stablePlaybackMs = 30_000;
const monitorStallMs = 15_000;

const streamPath = (id: string) => `/camera-streams/${encodeURIComponent(id)}`;

function stopStream(id: string) {
  return api(streamPath(id), {
    method: 'DELETE',
    ...jsonBody({}),
    keepalive: true,
    signal: AbortSignal.timeout?.(8000),
  }).catch(() => undefined);
}

const archiveDownloadUrl = (id: string, at: number) =>
  `${apiBase}/cameras/${encodeURIComponent(id)}/archive-download?at=${at}`;

/** Sample presented frames so a stalled decoder can be detected without a media error. */
function watchMonitorFrames(video: HTMLVideoElement, stalled: () => void): () => void {
  let lastFrameAt = performance.now();
  let currentTime = video.currentTime;
  let frameCallback: number | undefined;
  function reset() {
    lastFrameAt = performance.now();
  }
  function check() {
    if (document.hidden) {
      reset();
      return;
    }
    if (typeof video.requestVideoFrameCallback === 'function') {
      frameCallback ??= video.requestVideoFrameCallback(() => {
        frameCallback = undefined;
        reset();
      });
    } else if (video.currentTime !== currentTime) {
      currentTime = video.currentTime;
      reset();
    }
    if (performance.now() - lastFrameAt >= monitorStallMs) stalled();
  }
  document.addEventListener('visibilitychange', reset);
  const timer = window.setInterval(check, 2000);
  check();
  return () => {
    document.removeEventListener('visibilitychange', reset);
    window.clearInterval(timer);
    if (frameCallback !== undefined) video.cancelVideoFrameCallback(frameCallback);
  };
}

function useCameraPlayback({
  id,
  channel,
  archiveAt,
  enabled = true,
  reconnect = false,
  videoRelease,
}: {
  id: string;
  channel?: string;
  archiveAt?: number;
  enabled?: boolean;
  reconnect?: boolean;
  videoRelease: RefObject<Promise<void>>;
}) {
  const media = useRef<HTMLVideoElement>(null);
  const consecutiveFailures = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<VideoState>({ kind: 'starting' });
  const [resolution, setResolution] = useState('');

  useEffect(() => {
    if (!enabled) return;
    const video = media.current!;
    const status = new AbortController();
    const previousRelease = videoRelease.current;
    let player: Hls | undefined;
    let starting: Promise<string> | undefined;
    let deadline: number | undefined;
    let reconnectTimer: number | undefined;
    let readyAt: number | undefined;
    let streamId: string | undefined;
    let stopWatchingFrames: (() => void) | undefined;
    setState((current) =>
      current.kind === 'starting' || current.kind === 'reconnecting'
        ? current
        : { kind: 'starting' },
    );
    setResolution('');

    function updateResolution() {
      const { videoWidth, videoHeight } = video;
      if (videoWidth && videoHeight) setResolution(`${videoWidth} × ${videoHeight}`);
    }

    function ready() {
      if (status.signal.aborted) return;
      window.clearTimeout(deadline);
      readyAt ??= performance.now();
      if (reconnect)
        stopWatchingFrames ??= watchMonitorFrames(video, () =>
          fail('Камера перестала показывать видео.', true),
        );
      updateResolution();
      setState({ kind: 'ready' });
    }

    function release() {
      if (status.signal.aborted) return;
      status.abort();
      window.clearTimeout(deadline);
      stopWatchingFrames?.();
      video.removeEventListener('canplay', ready);
      video.removeEventListener('resize', updateResolution);
      video.removeEventListener('error', mediaError);
      video.removeEventListener('ended', mediaError);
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

    function fail(message: string, transient = false) {
      if (status.signal.aborted) return;
      release();
      if (!reconnect || !transient) {
        setState({ kind: 'error', message });
        return;
      }
      if (readyAt !== undefined && performance.now() - readyAt >= stablePlaybackMs)
        consecutiveFailures.current = 0;
      const step = consecutiveFailures.current;
      consecutiveFailures.current = Math.min(step + 1, reconnectDelays.length - 1);
      setState({ kind: 'reconnecting' });
      reconnectTimer = window.setTimeout(
        () => setAttempt((value) => value + 1),
        reconnectDelays[step],
      );
    }

    function mediaError() {
      fail('Браузер потерял видеопоток камеры.', true);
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
        ...(reconnect && { signal: AbortSignal.timeout?.(30_000) }),
        ...jsonBody({
          ...(channel === undefined ? {} : { channel }),
          ...(allowHevc ? { allowHevc } : {}),
          ...(archiveAt === undefined ? {} : { archiveAt }),
        }),
      }).then((started) => {
        if (typeof started?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(started.id))
          throw new Error('Хаб вернул некорректный идентификатор видеопотока.');
        return started.id;
      });
      streamId = await starting;
      if (status.signal.aborted) return;
      const route = streamPath(streamId);
      deadline = window.setTimeout(
        () => fail('Камера не начала передавать видео вовремя.', true),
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
      if (reconnect) video.addEventListener('ended', mediaError);
      if (useHls) {
        player = new HlsPlayer({
          enableWorker: false,
          preferManagedMediaSource: true,
          backBufferLength: 10,
        });
        player.on(HlsPlayer.Events.ERROR, (_event, data) => {
          if (data.fatal) fail('Не удалось воспроизвести видеопоток камеры.', true);
        });
        player.loadSource(url);
        player.attachMedia(video);
      } else {
        video.src = url;
      }
    }

    void connect().catch((reason) => {
      const transient =
        reason instanceof ApiError &&
        ([0, 408, 429].includes(reason.status) ||
          reason.status >= 500 ||
          (streamId !== undefined && [404, 410].includes(reason.status)));
      fail(reason instanceof Error ? reason.message : 'Не удалось открыть видеопоток.', transient);
    });
    return () => {
      window.clearTimeout(reconnectTimer);
      release();
    };
  }, [attempt, id, channel, videoRelease, archiveAt, enabled, reconnect]);

  function restart() {
    consecutiveFailures.current = 0;
    setResolution('');
    setState({ kind: 'starting' });
    setAttempt((value) => value + 1);
  }

  return { media, state, resolution, restart };
}

function CameraPlaybackStatus({
  state,
  loadingMessage,
  restart,
}: {
  state: VideoState;
  loadingMessage: string;
  restart: () => void;
}) {
  if (state.kind === 'starting' || state.kind === 'reconnecting') {
    return (
      <div class="camera-video-status" role="status">
        {state.kind === 'reconnecting' ? 'Переподключаем камеру…' : loadingMessage}
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div class="camera-video-status">
        <p class="camera-error" role="alert">
          {state.message}
        </p>
        <button type="button" class="button secondary" onClick={restart}>
          Повторить
        </button>
      </div>
    );
  }
  return null;
}

export function CameraMonitorVideo({
  id,
  name,
  videoRelease,
}: {
  id: string;
  name: string;
  videoRelease?: RefObject<Promise<void>>;
}) {
  const localRelease = useRef<Promise<void>>(Promise.resolve());
  const { media, state, restart } = useCameraPlayback({
    id,
    reconnect: true,
    videoRelease: videoRelease ?? localRelease,
  });
  return (
    <div class="camera-video-player camera-monitor-video" data-camera-video-state={state.kind}>
      <video ref={media} aria-label={`Видео с камеры ${name}`} autoPlay playsInline muted />
      <CameraPlaybackStatus state={state} loadingMessage="Подключаем видео…" restart={restart} />
    </div>
  );
}

export function CameraVideoDialog({
  id,
  name,
  archive = false,
  recordingStatus,
  videoRelease,
  close,
}: {
  id: string;
  name: string;
  archive?: boolean;
  recordingStatus?: CameraRecordingStatus;
  videoRelease: RefObject<Promise<void>>;
  close: () => void;
}) {
  const [channel, setChannel] = useState<string>();
  const [archiveAt, setArchiveAt] = useState<number>();
  const waitingForTime = archive && archiveAt === undefined;
  const { media, state, resolution, restart } = useCameraPlayback({
    id,
    channel: archive ? undefined : channel,
    archiveAt,
    enabled: !waitingForTime,
    videoRelease,
  });
  return (
    <CameraMediaDialog
      name={archive ? `Архив · ${name}` : name}
      close={close}
      archive={archive}
      actions={
        archive ? (
          state.kind === 'ready' &&
          archiveAt !== undefined && (
            <a
              class="button secondary"
              href={archiveDownloadUrl(id, archiveAt)}
              download
              data-camera-download
              onClick={(event) => {
                const at = archivePlaybackTime(archiveAt, media.current?.currentTime ?? 0);
                event.currentTarget.href = archiveDownloadUrl(id, at);
              }}
            >
              Скачать фрагмент
            </a>
          )
        ) : (
          <CameraProfileSelect
            id={id}
            channel={channel}
            onChange={(next) => {
              setChannel(next);
              restart();
            }}
          />
        )
      }
    >
      {archive && (
        <CameraArchiveTimeline
          cameraId={id}
          recordingStatus={recordingStatus}
          playbackStart={state.kind === 'ready' ? archiveAt : undefined}
          media={media}
          onPlay={(at) => {
            setArchiveAt(at);
            restart();
          }}
        />
      )}
      <div class="camera-video-player" data-camera-video-state={state.kind}>
        <video
          ref={media}
          aria-label={`Видео с камеры ${name}`}
          controls
          autoPlay
          playsInline
          muted
        />
        {waitingForTime ? (
          <div class="camera-video-status">Выберите дату и время записи.</div>
        ) : (
          <CameraPlaybackStatus
            state={state}
            loadingMessage={archive ? 'Открываем запись…' : 'Подключаем видео…'}
            restart={restart}
          />
        )}
      </div>
      {state.kind === 'ready' && resolution && (
        <div class="camera-video-resolution">
          {archiveAt !== undefined && (
            <time dateTime={new Date(archiveAt).toISOString()}>
              {new Date(archiveAt).toLocaleString('ru-RU')}
              {' · '}
            </time>
          )}
          Разрешение {resolution}
        </div>
      )}
    </CameraMediaDialog>
  );
}
