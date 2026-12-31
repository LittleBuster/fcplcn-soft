/**
 * @file cameras-model.ts
 * @brief Camera grid state and recording time conversions.
 */
/** An assignment is unique only within its home, even if a hub was restored from a backup. */
import {
  monitorLayouts,
  monitorLayout,
  type CameraArchiveInterval,
  type MonitorSettings,
} from '../../hub/shared/cameras.ts';

export interface MonitorContext {
  homeId: string;
  cameraId?: string;
  userId: string;
  origin: string;
  screenId: number;
  homes: { id: string; name: string }[];
  displays: { id: number; label: string }[];
  displayId: number;
}

export interface Choice {
  key: string;
  home: string;
  id: string;
  name: string;
}

/** @brief Scope saved grid state to its account and monitor. */
export function storageKey(context: MonitorContext) {
  const { origin, userId, homeId, screenId } = context;
  return 'fcplcn.monitor.' + JSON.stringify([origin, userId, homeId, screenId]);
}

export const cameraKey = (home: string, id: string) => home + ':' + id;

/** @brief Read and validate a saved monitor layout. */
export function readGrid(raw: string | null, context: MonitorContext): MonitorSettings | null {
  if (context.cameraId) {
    return { layout: '1', cameras: [cameraKey(context.homeId, context.cameraId)] };
  }
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw);
    if (!monitorLayout(saved?.layout) || !Array.isArray(saved.cameras)) return null;
    const seen = new Set<string>();
    const allowed = new Set(context.homes.map(({ id }) => id));
    const cameras = saved.cameras.slice(0, monitorLayouts['9'].slots).map((value: unknown) => {
      if (typeof value !== 'string' || seen.has(value) || !allowed.has(value.split(':')[0]))
        return '';
      seen.add(value);
      return value;
    });
    return { layout: saved.layout, cameras };
  } catch {
    return null;
  }
}

/** @brief Assign a camera to a monitor cell. */
export function assign(settings: MonitorSettings, slot: number, key: string): MonitorSettings {
  const cameras = [...settings.cameras];
  const duplicate = key ? cameras.indexOf(key) : -1;
  if (duplicate >= 0) cameras[duplicate] = cameras[slot] ?? '';
  cameras[slot] = key;
  return { ...settings, cameras };
}

/** @brief Find the local start and end of an archive day. */
export function dayBounds(day: string) {
  const date = new Date(day + 'T00:00:00');
  const from = date.getTime();
  date.setDate(date.getDate() + 1);
  return { from, to: date.getTime() };
}

const pad = (n: number) => String(n).padStart(2, '0');
/** @brief Format a recording date for the day selector. */
export function localDay(timestamp: number) {
  const date = new Date(timestamp);
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

/** @brief Format a recording timestamp in local time. */
export function localTime(timestamp: number) {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
}

/** @brief Test whether an instant is covered by a recording. */
export function hasRecording(intervals: CameraArchiveInterval[] | undefined, at: number) {
  return !!intervals?.some(({ startAt, endAt }) => startAt <= at && at < endAt);
}

/** Suggest the newest time shared by the largest number of cameras, avoiding gaps. */
export function commonTime(tracks: CameraArchiveInterval[][]): number | undefined {
  const changes = new Map<number, number>();
  for (const track of tracks) {
    let previousEnd = 0;
    for (const { startAt, endAt } of track) {
      const start = Math.max(previousEnd, Math.ceil(startAt / 1000) * 1000);
      const end = Math.ceil(endAt / 1000) * 1000;
      if (!(end > start)) continue;
      changes.set(start, (changes.get(start) ?? 0) + 1);
      changes.set(end, (changes.get(end) ?? 0) - 1);
      previousEnd = end;
    }
  }
  let count = 0,
    best = 0,
    last = 0;
  let suggested: number | undefined;
  for (const [at, delta] of [...changes].sort(([a], [b]) => a - b)) {
    if (!delta) continue;
    if (count > 0 && count >= best) {
      best = count;
      suggested = Math.max(last, at - 30_000);
    }
    count += delta;
    last = at;
  }
  return suggested;
}
