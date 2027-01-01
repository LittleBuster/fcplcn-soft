/**
 * @file notification-client.cts
 * @brief Delivery of live cloud notifications and incident photos.
 */
'use strict';
import type { CloudSession, WireObject } from './model.js';

// The event stream is only a wake-up. Never trust a push payload or follow a supplied URL.
// Fetch incidents and images from the authorized inbox, also on reconnect and during outages.
const { MAX_ALARM_CAMERA_JPEG_BYTES, cameraIdPattern } = require('./generated/cameras.cjs');
const id = new RegExp('^' + cameraIdPattern + '$');
const uuid = (value: unknown) => typeof value === 'string' && id.test(value);
const kinds = ['security', 'leak', 'power', 'offline', 'other'];

/** @brief Extract supported incidents from a notification record. */
function incident(row: WireObject) {
  if (
    !uuid(row?.id) ||
    !uuid(row.homeId) ||
    typeof row.homeName !== 'string' ||
    typeof row.at !== 'string' ||
    !Number.isFinite(Date.parse(row.at)) ||
    typeof row.message !== 'string' ||
    !row.message ||
    row.message.length > 4096 ||
    typeof row.read !== 'boolean'
  )
    return;
  const kind = kinds.includes(row.kind) ? row.kind : 'other';
  return {
    id: row.id,
    homeId: row.homeId,
    homeName: row.homeName.slice(0, 96),
    at: row.at,
    message: row.message,
    kind,
    ...(row.recovered === true && { recovered: true }),
    ...(typeof row.deviceId === 'string' &&
      /^fcplcn-[\w-]{1,96}$/.test(row.deviceId) && { deviceId: row.deviceId }),
    ...(kind === 'security' && uuid(row.cameraId) && { cameraId: row.cameraId }),
  };
}

/** @brief Validate a JPEG attachment before displaying it. */
function photoURL(jpeg: unknown) {
  if (typeof jpeg !== 'string' || jpeg.length > 4 * Math.ceil(MAX_ALARM_CAMERA_JPEG_BYTES / 3))
    return;
  const image = Buffer.from(jpeg, 'base64');
  if (
    image.length >= 5 &&
    image.readUInt16BE() === 0xffd8 &&
    image[2] === 0xff &&
    image.readUInt16BE(image.length - 2) === 0xffd9 &&
    image.toString('base64') === jpeg
  )
    return 'data:image/jpeg;base64,' + jpeg;
}

/** @brief Deliver unread incidents and restore the stream after disconnects. */
function watchNotifications(
  session: CloudSession,
  request: (path: string, signal: AbortSignal, options: WireObject) => Promise<WireObject>,
  {
    onEvent,
    onExpired,
    onUnread,
  }: {
    onEvent: (event: WireObject) => void;
    onExpired?: () => void;
    onUnread?: (count: number) => void;
  },
) {
  const life = new AbortController();
  const seen = new Set<string>();
  const subscribedAt = Date.now();
  const since = session.notificationSinceUs;
  let started = false,
    initialReadFailed = false,
    reading = false,
    pending = false,
    loadingPhotos = 0;
  let stream: AbortController | undefined,
    retry: NodeJS.Timeout | undefined,
    backoff = 1000;
  const alive = () => !life.signal.aborted && session.user.notificationsEnabled;
  const allowed = (event: WireObject) =>
    alive() && session.homes.some((home) => home.id === event.homeId);

  async function deliverWithPhoto(event: WireObject) {
    loadingPhotos++;
    try {
      const data = await request('/notifications/' + event.id + '/photo', life.signal, {
        timeout: 5000,
      });
      const photo = photoURL(data?.jpeg);
      if (photo) event.photo = photo;
    } catch (error) {
      // A revoked receipt must not produce a delayed desktop alert.
      if (
        [401, 403, 404].includes((error as { status: number }).status) ||
        (error as { code: string }).code === 'ABORTED'
      ) {
        // A future read can retry if only the cookie changed or the attachment was pruned.
        seen.delete(event.id);
        return;
      }
      // A network failure fetching an optional image must not suppress the alarm.
    } finally {
      loadingPhotos--;
    }
    if (allowed(event)) onEvent(event);
  }

  async function read() {
    if (!alive()) return;
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    try {
      const result = await request('/notifications', life.signal, { timeout: 12000 });
      if (!alive()) return;
      if (!Array.isArray(result?.notifications) || result.notifications.length > 80) {
        if (!started) initialReadFailed = true;
        return;
      }
      if (Number.isSafeInteger(result.unread) && result.unread >= 0) onUnread?.(result.unread);
      // The session and receipts share the cloud DB clock, regardless of the PLC or desktop clock.
      // Older clouds only provide the observation time, used on recovery from a failed first read.
      const fresh = [];
      for (const row of result.notifications.slice().reverse()) {
        const event = incident(row);
        if (!event || seen.has(event.id) || !allowed(event)) continue;
        seen.add(event.id);
        if (seen.size > 512) seen.delete(seen.values().next().value!);
        const newArrival =
          typeof since === 'number' &&
          Number.isSafeInteger(since) &&
          Number.isSafeInteger(row.receivedUs)
            ? row.receivedUs >= since
            : initialReadFailed && Date.parse(event.at) >= subscribedAt;
        if (!row.read && (started || newArrival)) fresh.push([row, event]);
      }
      if (!started && session.notificationSinceUs === since) delete session.notificationSinceUs;
      started = true;
      // An unavailable camera image must not hold up the next alert. During a flood
      // the inbox retains the remaining photos for viewing on demand.
      for (const [row, event] of fresh) {
        if (!allowed(event)) continue;
        if (row.hasPhoto === true && loadingPhotos < 4)
          void deliverWithPhoto(event).catch(() => {});
        else onEvent(event);
      }
    } catch {
      if (!started) initialReadFailed = true;
    } finally {
      reading = false;
      if (pending) {
        pending = false;
        void read();
      }
    }
  }

  async function connect() {
    if (!alive()) return;
    const controller = new AbortController();
    stream = controller;
    let watchdog: NodeJS.Timeout | undefined;
    const watch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => controller.abort(), 50000).unref();
    };
    try {
      watch();
      const response = await request('/notifications/stream', controller.signal, {
        stream: true,
        timeout: 3600000,
      });
      if (
        !alive() ||
        stream !== controller ||
        response.status !== 200 ||
        response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream'
      ) {
        await response.body?.cancel();
        return;
      }
      // Cover incidents between the previous read and registration of this listener.
      void read();
      const decoder = new TextDecoder();
      let partial = '';
      for await (const chunk of response.body) {
        if (!alive() || stream !== controller || chunk.length > 65536) break;
        watch();
        backoff = 1000;
        const lines = (partial + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
        partial = lines.pop()!;
        if (partial.length > 1024) break;
        if (lines.includes('data: changed')) void read();
      }
    } catch (error) {
      if ([404, 405].includes((error as { status: number }).status)) backoff = 60000;
    } finally {
      clearTimeout(watchdog);
      if (stream === controller && alive()) {
        retry = setTimeout(connect, backoff).unref();
        backoff = Math.min(60000, backoff * 2);
      }
    }
  }

  function reconnect() {
    clearTimeout(retry);
    stream?.abort();
    void connect();
  }
  function stop() {
    session.abort.signal.removeEventListener('abort', ended);
    clearInterval(fallback);
    clearTimeout(retry);
    life.abort();
    stream?.abort();
    seen.clear();
  }
  function ended() {
    stop();
    if (session.abort.signal.reason === 'expired') onExpired?.();
  }
  const fallback = setInterval(read, 30000).unref();
  session.abort.signal.addEventListener('abort', ended, { once: true });
  void read();
  void connect();
  return { stop, reconnect };
}

module.exports = { watchNotifications };
