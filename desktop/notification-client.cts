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
  let seen = new Set<string>();
  let lastUnread: number | undefined;
  let nextReconciliation = 0;
  const recheckReceipts = new Set<string>();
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
        // Reconfirm the receipt before delivering text without a pruned attachment.
        // Its page may be behind newer notifications already in seen.
        if (allowed(event)) {
          recheckReceipts.add(event.id);
          void read();
        }
        return;
      }
      // A network failure fetching an optional image must not suppress the alarm.
    } finally {
      loadingPhotos--;
    }
    if (allowed(event)) onEvent(event);
  }

  /** @brief Reconcile late commits against the current session without replaying older alerts. */
  async function inbox(recheck: Set<string>, restart = true): Promise<WireObject[] | undefined> {
    const rows: WireObject[] = [];
    const cursors = new Set<string>();
    const missing = new Set(recheck);
    let stopAfter = Infinity;
    let path = '/notifications';
    let total = 0;
    let counted = 0;
    let changed = false;
    let reconcile = false;
    while (alive()) {
      const result = await request(path, life.signal, { timeout: 12000 });
      if (!alive()) return;
      const page: WireObject[] = result?.notifications;
      if (!Array.isArray(page) || page.length > 80) throw Error('Invalid notification page');
      // Revoking another home can delete the cursor between requests. Discard the
      // partial scan and restart once. Further changes wait for the next wake-up.
      if (cursors.size && !page.length) {
        if (restart) return inbox(recheck, false);
        throw Error('Notification cursor disappeared');
      }
      if (!cursors.size) {
        total = result.unread;
        if (Number.isSafeInteger(total) && total >= 0) onUnread?.(total);
        // A transaction may commit behind any number of already displayed pages.
        // Also reconcile periodically when reads and new arrivals cancel each other out.
        reconcile =
          since !== undefined && (total !== lastUnread || Date.now() >= nextReconciliation);
      } else if (result.unread !== total && since !== undefined) {
        changed = true;
        stopAfter = Infinity;
      }
      const pageNumber = cursors.size + 1;
      if (
        !reconcile &&
        !changed &&
        stopAfter === Infinity &&
        page.some((row) => seen.has(row?.id))
      ) {
        stopAfter = pageNumber + (since === undefined ? 0 : 1);
      }
      for (const row of page) {
        const retry = missing.delete(row?.id);
        if (pageNumber <= stopAfter || retry) rows.push(row);
      }
      counted += page.filter((row) => row?.read === false).length;
      const cursor = result.nextBefore;
      const oldest = page.at(-1);
      // The unread count is a snapshot from page one. A late commit can consume
      // that count and move the specific receipt being verified to the next page.
      if (
        !cursor ||
        (!started && since === undefined && !initialReadFailed) ||
        (!changed && !missing.size && (counted >= total || pageNumber >= stopAfter)) ||
        (typeof since === 'number' &&
          oldest &&
          Number.isSafeInteger(oldest.receivedUs) &&
          oldest.receivedUs < since)
      )
        break;
      if (!uuid(cursor) || cursor !== oldest?.id || cursors.has(cursor))
        throw Error('Invalid notification cursor');
      cursors.add(cursor);
      path = '/notifications?before=' + cursor;
    }
    // Only prune the delivery index after a complete, stable traversal. Keep IDs
    // for the active inbox instead of evicting earlier alarms from large bursts.
    if (changed) lastUnread = undefined;
    else if (reconcile) {
      lastUnread = total;
      nextReconciliation = Date.now() + 5 * 60_000;
      seen = new Set(rows.filter((row) => seen.has(row?.id)).map((row) => row.id));
    }
    return rows;
  }

  async function read() {
    if (!alive()) return;
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    try {
      // Do not advance seen until all pages succeeded. A failed tail must be retried.
      const recheck = new Set(recheckReceipts);
      const rows = await inbox(recheck);
      if (!rows || !alive()) return;
      for (const id of recheck) recheckReceipts.delete(id);
      // The session and receipts share the cloud DB clock, regardless of the PLC or desktop clock.
      // Older clouds only provide the observation time, used on recovery from a failed first read.
      const fresh: [WireObject, WireObject][] = [];
      for (const row of rows.reverse()) {
        const event = incident(row);
        if (!event || (seen.has(event.id) && !recheck.has(event.id)) || !allowed(event)) continue;
        seen.add(event.id);
        if (since === undefined && seen.size > 512) seen.delete(seen.values().next().value!);
        const newArrival =
          typeof since === 'number' &&
          Number.isSafeInteger(since) &&
          Number.isSafeInteger(row.receivedUs)
            ? row.receivedUs >= since
            : started || (initialReadFailed && Date.parse(event.at) >= subscribedAt);
        if (!row.read && newArrival) fresh.push([row, event]);
      }
      if (!started && session.notificationSinceUs === since) delete session.notificationSinceUs;
      started = true;
      // An unavailable camera image must not hold up the next alert. During a flood
      // the inbox retains the remaining photos for viewing on demand.
      for (const [row, event] of fresh) {
        if (!allowed(event)) continue;
        if (row.hasPhoto === true && !recheck.has(event.id) && loadingPhotos < 4)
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
