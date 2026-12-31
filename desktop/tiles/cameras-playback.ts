/**
 * @file cameras-playback.ts
 * @brief Archive loading, segment selection and synchronization.
 */
import type { CameraArchive, CameraArchiveInterval } from '../../hub/shared/cameras.ts';
import type { Choice } from './cameras-model.ts';

export type Tracks = Record<string, { intervals: CameraArchiveInterval[]; error?: string }>;

/** @brief Delay an archive retry until the request is cancelled or ready. */
function waitToRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

// Archive listings share the eight general RPC slots on a hub with other clients.
// Limit reads per home and retry only this idempotent request if the queue was full.
/** @brief Limit simultaneous archive requests per home. */
export async function loadArchives(
  cameras: Choice[],
  signal: AbortSignal,
  read: (camera: Choice) => Promise<CameraArchive>,
): Promise<Tracks> {
  const tracks: Tracks = {};
  const queues = new Map<string, Choice[]>();
  for (const camera of cameras) {
    if (!queues.has(camera.home)) queues.set(camera.home, []);
    queues.get(camera.home)!.push(camera);
  }
  async function worker(queue: Choice[]) {
    while (!signal.aborted && queue.length) {
      const camera = queue.shift()!;
      for (let attempt = 0; !signal.aborted; attempt++) {
        try {
          const { intervals } = await read(camera);
          tracks[camera.key] = { intervals };
          break;
        } catch (reason) {
          if (signal.aborted) return;
          if ((reason as { status?: number })?.status === 429 && attempt < 2) {
            await waitToRetry(250 * 2 ** attempt, signal);
            continue;
          }
          tracks[camera.key] = {
            intervals: [],
            error: reason instanceof Error ? reason.message : 'Архив недоступен.',
          };
          break;
        }
      }
    }
  }
  await Promise.all(
    [...queues.values()].flatMap((queue) =>
      Array.from({ length: Math.min(3, queue.length) }, () => worker(queue)),
    ),
  );
  return tracks;
}

export type PlaybackPlan = { at: number; streams: Map<string, { at: number; until: number }> };

// One HLS stream can span several adjacent fragments, but must never cross a gap.
/** @brief Find the end of continuous recorded coverage. */
function continuousEnd(intervals: CameraArchiveInterval[], at: number) {
  let until = at;
  for (const { startAt, endAt } of intervals) {
    if (startAt > until) break;
    until = Math.max(until, endAt);
  }
  return until;
}

/** Keep unaffected streams mounted. Each joining or resumed camera gets its own seek time. */
export function playbackPlan(
  tracks: Tracks,
  at: number,
  previous?: PlaybackPlan,
  ended = new Set<string>(),
): PlaybackPlan | undefined {
  // Muxing can finish a fraction of a frame before the next fragment's timestamp.
  for (const key of ended) {
    const boundary = tracks[key].intervals.find(({ endAt }) => endAt > at && endAt - at <= 250);
    if (boundary) at = boundary.endAt;
  }
  const streams: PlaybackPlan['streams'] = new Map();
  let changed = false;
  for (const [key, { intervals }] of Object.entries(tracks)) {
    const running = previous?.streams.get(key);
    if (running && at < running.until && !ended.has(key)) {
      streams.set(key, running);
      continue;
    }
    const until = continuousEnd(intervals, at);
    if (until > at && running?.at !== at) {
      streams.set(key, { at, until });
      changed = true;
    }
  }
  if (!streams.size) {
    // Skip only intervals missing from *all* cameras during continuous playback.
    if (!previous) return;
    let next = Infinity;
    for (const { intervals } of Object.values(tracks)) {
      const future = intervals.find(({ startAt }) => startAt > at);
      if (future) next = Math.min(next, future.startAt);
    }
    return Number.isFinite(next) ? playbackPlan(tracks, next) : undefined;
  }
  if (!changed && streams.size === previous?.streams.size) return previous;
  return { at, streams };
}

export type TimedVideo = { video: HTMLVideoElement; origin: number };

/** A player may start at a previous keyframe. Compare wall-clock times, never raw offsets. */
export function synchronize(videos: TimedVideo[], position: number) {
  const lead = Math.max(
    position,
    ...videos.map(({ video, origin }) => origin + Math.round(video.currentTime * 1000)),
  );
  for (const { video, origin } of videos) {
    if (video.ended || video.seeking) continue;
    const target = (lead - origin) / 1000;
    const lag = target - video.currentTime;
    if (lag > 0.45) {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= target && target < video.buffered.end(i)) {
          video.currentTime = target;
          break;
        }
      }
    }
    const rate = lag > 0.1 ? 1.05 : 1;
    if (video.playbackRate !== rate) video.playbackRate = rate;
    if (video.paused) void video.play().catch(() => {});
  }
  return lead;
}
