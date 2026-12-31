/**
 * @file archive-timeline.tsx
 * @brief Календарь архива и шкала доступных записей в локальном времени браузера.
 */
import type { RefObject } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type {
  CameraArchive,
  CameraArchiveInterval,
  CameraRecordingStatus,
} from '../../../../shared/cameras.js';
import { api } from '../../api';
import { Icon } from '../../icons';

/** @brief Дополняет компонент даты или времени до двух цифр. */
const pad = (value: number) => String(value).padStart(2, '0');

/** @brief Преобразует момент записи в местную дату для календаря. */
function localDate(date: Date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** @brief Форматирует время фрагмента по часам браузера. */
function localTime(at: number) {
  const date = new Date(at);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** @brief Прибавляет позицию проигрывателя в секундах к началу записи в миллисекундах. */
export function archivePlaybackTime(startAt: number, position: number): number {
  return Number.isFinite(position) ? startAt + Math.floor(position * 1000) : startAt;
}

type ArchiveState =
  | { kind: 'loading'; day: string }
  | { kind: 'loaded'; day: string; archive: CameraArchive }
  | { kind: 'error'; day: string; message: string };

/** @brief Связывает календарь и шкалу записей камеры с позицией проигрывателя. */
export function CameraArchiveTimeline({
  cameraId,
  recordingStatus,
  playbackStart,
  media,
  onPlay,
}: {
  cameraId: string;
  recordingStatus?: CameraRecordingStatus;
  playbackStart?: number;
  media: RefObject<HTMLVideoElement | null>;
  onPlay: (at: number) => void;
}) {
  const [day, setDay] = useState(() => localDate(new Date()));
  const [time, setTime] = useState('');
  const [lookup, setLookup] = useState<ArchiveState>();
  const [refresh, setRefresh] = useState(0);
  const [playingFragment, setPlayingFragment] = useState<CameraArchiveInterval>();
  const first = new Date(`${day}T00:00:00`);
  const from = first.getTime();
  first.setDate(first.getDate() + 1);
  const to = first.getTime();

  useEffect(() => {
    if (!Number.isFinite(from) || !Number.isFinite(to)) return;
    const request = new AbortController();
    setLookup({ kind: 'loading', day });
    void api<CameraArchive>(
      `/cameras/${encodeURIComponent(cameraId)}/archive?from=${from}&to=${to}`,
      {
        signal: request.signal,
      },
    )
      .then((archive) => {
        if (request.signal.aborted) return;
        setLookup({ kind: 'loaded', day, archive });
        const latest = archive.intervals.at(-1);
        if (latest) {
          const at = Math.max(latest.startAt, latest.endAt - 30_000);
          setTime((current) => current || localTime(Math.ceil(at / 1000) * 1000));
        }
      })
      .catch((reason) => {
        if (!request.signal.aborted)
          setLookup({
            kind: 'error',
            day,
            message: reason instanceof Error ? reason.message : 'Не удалось получить архив.',
          });
      });
    return () => request.abort();
  }, [cameraId, day, from, to, refresh]);

  const current = lookup?.day === day ? lookup : undefined;
  const archive = current?.kind === 'loaded' ? current.archive : undefined;
  const fragments = archive?.intervals;
  const playing =
    playbackStart !== undefined && playingFragment && fragments?.includes(playingFragment)
      ? playingFragment
      : undefined;
  const at = new Date(`${day}T${time}`).getTime();
  const duration = Number.isFinite(to - from) ? to - from : 0;
  const playable = archive?.intervals.some(({ startAt, endAt }) => startAt <= at && at < endAt);
  const seconds = Number.isFinite(at) ? Math.min(duration, Math.max(0, at - from)) / 1000 : 0;

  useEffect(() => {
    const video = media.current;
    if (!video || playbackStart === undefined || !fragments) {
      setPlayingFragment(undefined);
      return;
    }
    /** @brief Синхронизирует отметку на шкале с воспроизводимым фрагментом. */
    const updatePlayingFragment = () => {
      const position = archivePlaybackTime(playbackStart, video.currentTime);
      setPlayingFragment(
        fragments.findLast(({ startAt, endAt }) => startAt <= position && position < endAt),
      );
    };
    updatePlayingFragment();
    video.addEventListener('timeupdate', updatePlayingFragment);
    return () => video.removeEventListener('timeupdate', updatePlayingFragment);
  }, [media, playbackStart, fragments]);

  return (
    <form
      class="camera-archive-controls"
      onSubmit={(event) => {
        event.preventDefault();
        if (playable) onPlay(at);
      }}
    >
      <div class="camera-archive-inputs">
        <label>
          Дата записи
          <input
            type="date"
            max={localDate(new Date())}
            value={day}
            onInput={(event) => {
              setDay(event.currentTarget.value);
              setTime('');
            }}
            required
            data-camera-archive-date
          />
        </label>
        <label>
          Время записи
          <input
            type="time"
            step={1}
            value={time}
            onInput={(event) => setTime(event.currentTarget.value)}
            required
            data-camera-archive-time
          />
        </label>
        <button class="button" type="submit" disabled={!playable} data-camera-archive-play>
          Смотреть запись
        </button>
        <button
          class="button secondary camera-archive-refresh"
          type="button"
          aria-label="Обновить архив"
          title="Обновить архив"
          onClick={() => setRefresh((value) => value + 1)}
          disabled={!day || current?.kind === 'loading'}
        >
          <Icon name="refresh" />
        </button>
      </div>
      {duration > 0 && (
        <div class="camera-archive-timeline">
          <div class="camera-archive-track" aria-hidden="true">
            {fragments?.map((fragment, index) => (
              <span
                class="camera-archive-interval"
                key={`${fragment.startAt}-${fragment.endAt}-${index}`}
                data-camera-archive-fragment
                data-camera-archive-playing={fragment === playing ? '' : undefined}
                style={{
                  left: `${((fragment.startAt - from) / duration) * 100}%`,
                  width: `${((fragment.endAt - fragment.startAt) / duration) * 100}%`,
                }}
                title={`${localTime(fragment.startAt)} — ${localTime(fragment.endAt)}`}
              />
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={duration / 1000 - 1}
            step={1}
            value={seconds}
            aria-label="Время на шкале записи"
            aria-valuetext={time || 'Начало дня'}
            disabled={!archive?.intervals.length}
            onInput={(event) => setTime(localTime(from + Number(event.currentTarget.value) * 1000))}
          />
          <div class="camera-archive-ticks" aria-hidden="true">
            <span>00:00</span>
            {[1, 2, 3].map((step) => (
              <span key={step}>{localTime(from + (duration * step) / 4).slice(0, 5)}</span>
            ))}
            <span>24:00</span>
          </div>
        </div>
      )}
      {playing && (
        <p class="camera-archive-playing" role="status" data-camera-archive-playing-label>
          Воспроизводится фрагмент {localTime(playing.startAt)} — {localTime(playing.endAt)}
        </p>
      )}
      {current?.kind === 'error' ? (
        <p class="camera-error" role="alert">
          {current.message}
        </p>
      ) : current?.kind === 'loading' ? (
        <p class="camera-form-hint" role="status">
          Загружаем архив…
        </p>
      ) : archive && !archive.intervals.length ? (
        <p class="camera-form-hint" role="status">
          За эту дату записей нет.
          {recordingStatus?.state === 'error' && ` ${recordingStatus.error ?? 'Ошибка записи.'}`}
        </p>
      ) : archive && time && !playable ? (
        <p class="camera-form-hint" role="status">
          В это время записи нет.
        </p>
      ) : null}
    </form>
  );
}
