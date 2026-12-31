/**
 * @file cameras-archive.tsx
 * @brief Archive controls and synchronized playback.
 */
/** Multi-camera playback uses one absolute timestamp. Never substitute live video for missing clips. */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';
import { Icon } from '../../hub/web/src/icons';
import type { CameraArchive } from '../../hub/shared/cameras';
import { CameraPlaybackStatus, useCameraPlayback } from '../../hub/web/src/features/cameras/video';
import { requestCamera } from './camera-bridge';
import {
  commonTime,
  dayBounds,
  hasRecording,
  localDay,
  localTime,
  type Choice,
} from './cameras-model';
import {
  loadArchives,
  playbackPlan,
  synchronize,
  type PlaybackPlan,
  type Tracks,
} from './cameras-playback';

type Running = { plan: PlaybackPlan; key: string };
type Playback = ReturnType<typeof useCameraPlayback>;
type Participant = {
  key: string;
  requested: number;
  origin: number;
  video: HTMLVideoElement;
  status: Playback['state']['kind'];
  still: HTMLCanvasElement;
};

/** @brief Pause archive playback while reconfiguring streams. */
function freeze(participant: Participant) {
  const { video, still } = participant;
  still.width = 0;
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) return;
  video.pause();
  still.width = Math.min(video.videoWidth, 1280);
  still.height = Math.round((video.videoHeight * still.width) / video.videoWidth);
  still.getContext('2d')?.drawImage(video, 0, 0, still.width, still.height);
}

/** @brief Coordinate playback positions across selected cameras. */
export function useArchive(enabled: boolean, cameras: Choice[]) {
  const [day, selectDay] = useState(() => localDay(Date.now()));
  const [position, selectPosition] = useState(Number.NaN);
  const time = Number.isFinite(position) ? localTime(position) : '';
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [tracks, setTracks] = useState<Tracks>({});
  const [playback, play] = useState<Running>();
  const [paused, setPaused] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const participants = useRef(new Map<string, Participant>());
  const { from, to } = dayBounds(day);
  const key = JSON.stringify([enabled, day, refresh, ...cameras.map(({ key }) => key)]);
  const active = playback?.key === key ? playback : undefined;
  const playable = Object.values(tracks).some(({ intervals }) => hasRecording(intervals, position));

  function seek(next: string) {
    play(undefined);
    setPaused(false);
    selectPosition(new Date(day + 'T' + next).getTime());
  }
  function changeDay(next: string) {
    seek('');
    selectDay(next);
  }
  function pause() {
    participants.current.forEach(freeze);
    setPaused(true);
    play(undefined);
  }
  function start(at: number) {
    if (!(from <= at && at < to)) return;
    const plan = playbackPlan(tracks, at);
    if (!plan) return;
    setPaused(false);
    setWaiting(true);
    play({ plan, key });
  }

  useEffect(() => {
    play(undefined);
    setPaused(false);
    setTracks({});
    setLoading(false);
    if (!enabled || !Number.isFinite(from) || !cameras.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    void loadArchives(cameras, signal, ({ id, home }) =>
      requestCamera<CameraArchive>(
        home,
        '/cameras/' + encodeURIComponent(id) + '/archive?from=' + from + '&to=' + to,
        { signal },
      ),
    ).then((next) => {
      if (signal.aborted) return;
      setTracks(next);
      setLoading(false);
      const suggested = commonTime(Object.values(next).map((track) => track.intervals));
      if (suggested !== undefined)
        selectPosition((value) => (Number.isFinite(value) ? value : suggested));
    });
    return () => controller.abort();
  }, [key]);

  useLayoutEffect(() => {
    if (!active) return;
    const { plan } = active;
    const deadline = performance.now() + 20_000;
    let cursor = plan.at;
    const timer = setInterval(() => {
      const current = [...participants.current.values()].filter(
        ({ key, requested }) => plan.streams.get(key)?.at === requested,
      );
      const ready = current.filter(({ status }) => status === 'ready');
      const pending =
        current.length < plan.streams.size || current.some(({ status }) => status === 'starting');
      if (pending && performance.now() < deadline) {
        for (const { video } of ready) video.pause();
        return;
      }
      setWaiting(false);
      if (!ready.length) return;
      const at = Math.min(to - 1, synchronize(ready, cursor));
      const ended = new Set(ready.filter(({ video }) => video.ended).map(({ key }) => key));
      const next = at < to - 1 ? playbackPlan(tracks, at, plan, ended) : undefined;
      if (next !== plan) {
        for (const { video } of ready) video.pause();
        selectPosition(next?.at ?? at);
        setWaiting(!!next);
        play(next && { plan: next, key });
      } else if (Math.floor(at / 1000) !== Math.floor(cursor / 1000)) {
        selectPosition(at);
      }
      cursor = at;
    }, 200);
    return () => clearInterval(timer);
  }, [active, tracks]);

  return {
    day,
    time,
    tracks,
    active,
    paused,
    loading,
    waiting,
    position,
    playable,
    from,
    to,
    start,
    seek,
    changeDay,
    pause,
    participants: participants.current,
    reload: () => setRefresh((n) => n + 1),
  };
}

type Player = ReturnType<typeof useArchive>;

/** @brief Render archive time and playback controls. */
export function ArchiveControls({ player, cameras }: { player: Player; cameras: Choice[] }) {
  const { day, time, position, from, to, tracks, active, paused, waiting, playable, loading } =
    player;
  const duration = to - from;
  const seconds = Number.isFinite(position) ? Math.floor((position - from) / 1000) : 0;
  const count = Object.values(tracks).filter(({ intervals }) =>
    hasRecording(intervals, position),
  ).length;
  return (
    <section class="monitor-archive" aria-label="Синхронный просмотр архива">
      <div class="monitor-toolbar">
        <input
          type="date"
          aria-label="Дата записи"
          value={day}
          max={localDay(Date.now())}
          onInput={(event) => player.changeDay(event.currentTarget.value)}
        />
        <input
          type="time"
          aria-label="Время записи"
          step={1}
          value={time}
          onInput={(event) => player.seek(event.currentTarget.value)}
        />
        <button
          type="button"
          class="button small"
          disabled={!active && (!playable || loading)}
          onClick={() => (active ? player.pause() : player.start(position))}
        >
          {active ? 'Пауза' : paused ? 'Продолжить' : 'Смотреть вместе'}
        </button>
        <button
          type="button"
          class="button secondary small"
          title="Обновить архив"
          aria-label="Обновить архив"
          onClick={player.reload}
          disabled={loading || !day}
        >
          <Icon name="refresh" />
        </button>
        <span role="status">
          {!cameras.length
            ? 'Выберите камеры'
            : loading
              ? 'Проверяем архивы…'
              : active && waiting
                ? 'Подключаем камеры…'
                : count
                  ? 'Запись · ' + count + ' из ' + cameras.length
                  : 'Для выбранного времени записей нет'}
        </span>
      </div>
      {duration > 0 && cameras.length > 0 && (
        <div class="monitor-timeline">
          <div class="monitor-ticks" aria-hidden="true">
            <span>00:00</span>
            {[1, 2, 3].map((n) => (
              <span key={n}>{localTime(from + (duration * n) / 4).slice(0, 5)}</span>
            ))}
            <span>24:00</span>
          </div>
          <svg
            viewBox={'0 0 1000 ' + cameras.length * 5}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {cameras.map((camera, i) => (
              <path
                key={camera.key}
                d={(tracks[camera.key]?.intervals ?? [])
                  .map(
                    ({ startAt, endAt }) =>
                      'M' +
                      (1000 * (startAt - from)) / duration +
                      ' ' +
                      (5 * i + 2.5) +
                      'H' +
                      (1000 * (endAt - from)) / duration,
                  )
                  .join('')}
              >
                <title>{camera.name}</title>
              </path>
            ))}
          </svg>
          <input
            type="range"
            min={0}
            step={1}
            max={duration / 1000 - 1}
            aria-label="Позиция всех камер"
            aria-valuetext={time}
            value={seconds}
            onInput={(event) =>
              player.seek(localTime(from + Number(event.currentTarget.value) * 1000))
            }
          />
        </div>
      )}
    </section>
  );
}

/** @brief Attach a recorded stream to a video cell. */
export function ArchiveVideo({
  id,
  name,
  track,
  player,
  videoRelease,
  transport,
}: {
  id: string;
  name: string;
  track: string;
  player: Player;
  videoRelease: RefObject<Promise<void>>;
  transport: NonNullable<Parameters<typeof useCameraPlayback>[0]['transport']>;
}) {
  const { tracks, active, paused, participants, loading, position } = player;
  const still = useRef<HTMLCanvasElement>(null);
  const found = hasRecording(tracks[track]?.intervals, position);
  const archiveAt = active?.plan.streams.get(track)?.at;
  const enabled = archiveAt !== undefined;
  const frozen = paused && found && !!still.current?.width;
  const { media, state, restart, archiveStartAt } = useCameraPlayback({
    id,
    videoRelease,
    transport,
    archiveAt,
    enabled,
    synchronized: true,
  });
  useLayoutEffect(() => {
    if (archiveAt === undefined || !media.current || !still.current) return;
    still.current.width = 0;
    participants.set(track, {
      key: track,
      requested: archiveAt,
      origin: archiveStartAt ?? archiveAt,
      video: media.current,
      status: state.kind,
      still: still.current,
    });
    return () => {
      participants.delete(track);
    };
  }, [archiveAt, archiveStartAt, state.kind, participants, track]);

  return (
    <div
      class="camera-video-player camera-monitor-video"
      data-camera-video-state={enabled ? state.kind : 'idle'}
    >
      <video
        ref={media}
        aria-label={'Запись с камеры ' + name}
        playsInline
        muted
        hidden={!enabled}
      />
      <canvas ref={still} width={0} hidden={!frozen} />
      {enabled ? (
        <CameraPlaybackStatus state={state} loadingMessage="Подключаем архив…" restart={restart} />
      ) : (
        !frozen && (
          <div class="camera-video-status">
            {loading
              ? 'Загружаем архив…'
              : (tracks[track]?.error ?? (found ? 'Запись доступна' : 'Нет записи'))}
          </div>
        )
      )}
    </div>
  );
}
