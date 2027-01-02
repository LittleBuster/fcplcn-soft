/**
 * @file bridge.ts
 * @brief Private WAN MQTT request/reply bridge. No offline command outbox or transparent LAN bridge.
 */
import { LinkDiagnostics, mqttErrorCode } from '../../hub/shared/node/link-diagnostics.js';
import mqtt, { type MqttClient } from 'mqtt';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { cameraRoute, cameraStreamRoute } from '../../hub/shared/cameras.js';
import {
  CLOUD_MAX_PACKET,
  CLOUD_TOPIC_PREFIX,
  cloudHubId,
  cloudObject,
  cloudPermitted,
  cloudBackgroundRead,
  type CloudActor,
  type CloudHubView,
  type CloudMethod,
  type CloudReply,
  type CloudRequest,
  type CloudState,
} from '../../hub/shared/cloud.js';
import { projectCloudState } from '../../hub/shared/public-snapshot.js';
import { checkedBrokerUrl } from './broker.js';
import { CloudError } from './errors.js';
import { recentSnapshot } from './storage/history.js';
import { hubLinkEvidence, type HubLinkTiming } from './hub-links.js';

export interface CloudBridgeOptions {
  brokerUrl: string;
  username: string;
  password: string;
  ca?: string;
  allowInsecureLoopback?: boolean;
  authorizeHub?: (hubId: string) => Promise<boolean>;
  onSnapshot?: (hubId: string, view: CloudHubView) => void | Promise<void>;
  staleAfterMs?: number;
  requestTimeoutMs?: number;
}
/** @brief Bind authorization, audit and queueing to one live session and monotonic budget. */
export interface HubIntent {
  sessionId: string | null;
  startedAt: number;
}
/** @brief Report an uplink failure with its HTTP status. */
export class CloudBridgeError extends Error {
  /** @brief Record the HTTP status and whether the operation outcome is unknown. */
  constructor(
    message: string,
    readonly statusCode = 503,
    readonly unknown = false,
  ) {
    super(message);
  }
}
interface Observation extends HubLinkTiming {
  state: CloudState;
  bytes: number;
  silenceLogged?: boolean;
  wall: string;
  counter: number;
  retired: Set<string>;
}
interface ReceivedState {
  state: CloudState;
  bytes: number;
  at: number;
  wall: string;
  generation: number;
}
interface ReceiveLane {
  pending?: ReceivedState;
  sessionId: string | null;
  sequence: number;
  retired: Set<string>;
}
interface SnapshotWrite {
  latest?: CloudHubView;
}
// Each lane retains at most one packet being processed and its latest replacement.
const ACTIVE_SNAPSHOT_LANES = 8;
const RETIRED_SESSIONS = 64;

/** @brief Remember a superseded hub session so late frames cannot revive it. */
function retireSession(sessions: Set<string>, id: string): void {
  sessions.add(id);
  if (sessions.size > RETIRED_SESSIONS) sessions.delete(sessions.values().next().value!);
}

/** @brief Check a received hub state before accepting its observation. */
function validState(hubId: string, value: unknown): value is CloudState {
  return (
    cloudObject(value) &&
    value.version === 1 &&
    value.hubId === hubId &&
    typeof value.sessionId === 'string' &&
    /^[a-zA-Z0-9_-]{1,96}$/.test(value.sessionId) &&
    Number.isSafeInteger(value.sequence) &&
    Number(value.sequence) >= 1 &&
    Number.isSafeInteger(value.uptimeMs) &&
    Number(value.uptimeMs) >= 0 &&
    Number.isInteger(value.requestSequence) &&
    Number(value.requestSequence) >= 0 &&
    Number(value.requestSequence) <= 0xffffffff &&
    cloudObject(value.snapshot) &&
    Array.isArray(value.snapshot.devices) &&
    cloudObject(value.snapshot.product) &&
    value.snapshot.product.name === 'FCPLCn'
  );
}
interface Entry {
  hubId: string;
  sessionId: string;
  onlineSince: number;
  id: string;
  method: CloudMethod;
  path: string;
  video: boolean;
  background: boolean;
  body?: Record<string, unknown>;
  actor: CloudActor;
  authorizeAtSend?: () => Promise<CloudActor>;
  sequence: number;
  expires: number;
  dispatching: boolean;
  sent: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve(value: { status: number; data: unknown }): void;
  reject(error: Error): void;
  signal?: AbortSignal;
  cancel(): void;
}
/** @brief Correlate MQTT requests with current hub sessions and persist their latest views. */
export class CloudBridge {
  private readonly diagnostics = new LinkDiagnostics('MQTT');
  private client: MqttClient | null = null;
  private ready = false;
  private generation = 0;
  private readonly observations = new Map<string, Observation>();
  private readonly queues = new Map<string, Entry[]>();
  private readonly backgroundQueues = new Map<string, Entry[]>();
  private readonly receiving = new Map<string, ReceiveLane>();
  private readonly persisting = new Map<string, SnapshotWrite>();
  private readonly revoked = new Set<string>();
  /** @brief Validate the broker endpoint before starting any MQTT connections. */
  constructor(private readonly options: CloudBridgeOptions) {
    checkedBrokerUrl(options.brokerUrl, options.allowInsecureLoopback);
  }
  /** @brief Check whether the MQTT bridge can handle requests. */
  get isReady(): boolean {
    return this.ready && this.client?.connected === true;
  }
  /** @brief Subscribe to hub state and reply topics. */
  async start(): Promise<void> {
    if (this.client) return;
    const client = mqtt.connect(this.options.brokerUrl, {
      protocolVersion: 5,
      clientId: 'fcplcn-cloud-bridge-' + randomUUID(),
      username: this.options.username,
      password: this.options.password,
      clean: true,
      queueQoSZero: false,
      reconnectPeriod: 1000,
      resubscribe: false, // The connect handler waits for this session's SUBACK.
      connectTimeout: 10000,
      rejectUnauthorized: true,
      ...(this.options.ca ? { ca: this.options.ca } : {}),
      properties: { sessionExpiryInterval: 0, maximumPacketSize: CLOUD_MAX_PACKET },
    });
    this.client = client;
    this.diagnostics.start();
    let disconnectedAt: number | undefined;
    const disconnect = () => {
      if (this.client !== client) return;
      if (disconnectedAt === undefined) {
        disconnectedAt = performance.now();
        this.diagnostics.warn('offline', 'Потеряна связь с облачным брокером');
      }
      this.invalidateLink('Связь с облачным брокером потеряна; команда не повторяется');
    };
    client.on('offline', disconnect);
    client.on('close', disconnect);
    client.on('error', (error) => {
      if (this.client === client)
        this.diagnostics.warn(
          'mqtt-error',
          'Ошибка облачного брокера, код ' + mqttErrorCode(error),
        );
    });
    client.on('disconnect', ({ reasonCode }) => {
      if (this.client === client)
        this.diagnostics.warn(
          'disconnect',
          'Облачный брокер прислал MQTT DISCONNECT, код ' + (reasonCode ?? 0),
        );
    });
    client.on('connect', () => {
      const generation = this.generation;
      client.subscribe(
        [
          `${CLOUD_TOPIC_PREFIX}/+/hello`,
          `${CLOUD_TOPIC_PREFIX}/+/state`,
          `${CLOUD_TOPIC_PREFIX}/+/reply`,
        ],
        { qos: 0, rap: true, rh: 2 },
        (error, grants) => {
          if (this.client === client && client.connected && this.generation === generation) {
            this.ready = !error && grants?.length === 3 && grants.every((row) => row.qos <= 2);
            if (this.ready) {
              const gap =
                disconnectedAt === undefined
                  ? ''
                  : ' после ' + Math.round(performance.now() - disconnectedAt) + ' мс простоя';
              this.diagnostics.info('Облачный канал управления готов' + gap);
              disconnectedAt = undefined;
            } else {
              const code = error ? mqttErrorCode(error) : grants?.map((row) => row.qos).join(', ');
              this.diagnostics.warn(
                'subscribe',
                'Не удалось подписаться на каналы хабов, код ' + (code || 'нет ответа'),
              );
            }
          }
        },
      );
    });
    client.on('message', (topic, payload, packet) => {
      if (
        this.client !== client ||
        !this.ready ||
        packet.retain ||
        payload.length > CLOUD_MAX_PACKET
      )
        return;
      const at = performance.now();
      const wall = new Date().toISOString();
      const match = /^fcplcn-cloud\/v1\/hubs\/([a-zA-Z0-9_-]{1,80})\/(hello|state|reply)$/.exec(
        topic,
      );
      if (!match) return;
      const [, hubId, kind] = match;
      if (this.revoked.has(hubId)) return;
      let value: unknown;
      try {
        value = JSON.parse(payload.toString());
      } catch {
        this.diagnostics.warn('json', `Хаб ${hubId}, некорректный JSON MQTT, ${payload.length} Б`);
        return;
      }
      if (kind === 'reply') {
        this.reply(hubId, value);
        return;
      }
      if (validState(hubId, value))
        this.receive(hubId, {
          state: value,
          at,
          wall,
          bytes: payload.length,
          generation: this.generation,
        });
      else
        this.diagnostics.warn(
          'invalid',
          `Хаб ${hubId}, неверный формат снимка, ${payload.length} Б`,
        );
    });
    await new Promise<void>((resolve, reject) => {
      const until = Date.now() + 11000;
      const timer = setInterval(() => {
        if (this.ready) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() >= until) {
          clearInterval(timer);
          reject(new CloudBridgeError('Облачный MQTT-канал не запущен'));
        }
      }, 20);
    });
  }
  /** @brief Close the broker connection and release pending operations. */
  async stop(): Promise<void> {
    this.diagnostics.stop();
    const client = this.client;
    this.client = null;
    this.invalidateLink('Облачный канал остановлен');
    for (const work of this.persisting.values()) work.latest = undefined;
    if (client) await new Promise<void>((resolve) => client.end(true, {}, () => resolve()));
  }
  /** @brief Prune expired cloud activity and observations. */
  pruneHistory(): void {
    for (const { state } of this.observations.values())
      state.snapshot = recentSnapshot(state.snapshot);
  }
  /** @brief Return observed link loss and recovery evidence. */
  linkEvidence() {
    const now = performance.now();
    for (const [id, row] of this.observations) {
      if (row.silenceLogged || this.liveObservation(id, row)) continue;
      row.silenceLogged = true;
      const requests =
        (this.queues.get(id)?.length ?? 0) + (this.backgroundQueues.get(id)?.length ?? 0);
      this.diagnostics.warn(
        'stale:' + id,
        `Хаб ${id}, нет свежих данных. Снимок №${row.state.sequence}, ${row.bytes} Б, ${Math.round(now - row.at)} мс назад. Брокер ${this.ready ? 'на связи' : 'недоступен'}, запросов в очереди ${requests}`,
      );
    }
    return hubLinkEvidence(this.observations, now, (id) => !!this.liveObservation(id));
  }
  /** @brief Return the latest view and current command availability. */
  snapshot(hubId: string): CloudHubView {
    const row = this.observations.get(hubId);
    return {
      online: Boolean(this.liveObservation(hubId, row)),
      sessionId: row?.state.sessionId || null,
      lastSeenAt: row?.wall || null,
      snapshot: row ? structuredClone(recentSnapshot(row.state.snapshot)) : null,
    };
  }
  /** @brief Check the observation against the active session and freshness deadline. */
  private liveObservation(hubId: string, row = this.observations.get(hubId)) {
    return this.ready &&
      !this.revoked.has(hubId) &&
      row &&
      row.onlineSince !== null &&
      performance.now() - row.at <= (this.options.staleAfterMs ?? 15000)
      ? row
      : undefined;
  }
  /** @brief Invalidate pending work for a revoked hub. */
  revoke(hubId: string): void {
    this.revoked.add(hubId);
    this.observations.delete(hubId);
    const receiving = this.receiving.get(hubId);
    if (receiving) receiving.pending = undefined;
    const persisting = this.persisting.get(hubId);
    if (persisting) persisting.latest = undefined;
    this.cancelHub(hubId, 'Доступ хаба отозван');
  }
  /** @brief Mark the broker link unavailable and fail outstanding work. */
  private invalidateLink(message: string): void {
    this.ready = false;
    this.generation++;
    for (const queues of [this.queues, this.backgroundQueues])
      for (const id of queues.keys()) this.cancelHub(id, message);
    for (const row of this.observations.values()) row.onlineSince = null;
    for (const lane of this.receiving.values()) {
      lane.pending = undefined;
      lane.sessionId = null;
      lane.sequence = 0;
      lane.retired.clear();
    }
  }
  /** @brief Queue an incoming frame for the identified hub. */
  private receive(hubId: string, frame: ReceivedState): void {
    const { sessionId, sequence } = frame.state;
    const previous = this.observations.get(hubId);
    let lane = this.receiving.get(hubId);
    if (
      previous?.retired.has(sessionId) ||
      lane?.retired.has(sessionId) ||
      (sessionId === previous?.state.sessionId && sequence <= previous.state.sequence) ||
      (sessionId === lane?.sessionId && sequence <= lane.sequence)
    )
      return;
    if (previous && previous.state.sessionId !== sessionId) {
      if (previous.onlineSince !== null)
        this.diagnostics.warn(
          'session:' + hubId,
          `Хаб ${hubId} сменил сеанс MQTT. Предыдущий снимок №${previous.state.sequence}, ${Math.round(frame.at - previous.at)} мс назад`,
        );
      retireSession(previous.retired, previous.state.sessionId);
      previous.onlineSince = null;
      this.cancelHub(hubId, 'Хаб переподключился; прежняя команда не повторяется');
    }
    if (lane) {
      if (lane.sessionId && lane.sessionId !== sessionId)
        retireSession(lane.retired, lane.sessionId);
      lane.sessionId = sessionId;
      lane.sequence = sequence;
      lane.pending = frame;
      return;
    }
    if (this.receiving.size >= ACTIVE_SNAPSHOT_LANES) {
      this.diagnostics.warn(
        'capacity',
        `Хаб ${hubId}, снимок №${sequence} пропущен. Заняты все ${ACTIVE_SNAPSHOT_LANES} обработчиков`,
      );
      return;
    }
    lane = { sessionId, sequence, retired: new Set() };
    this.receiving.set(hubId, lane);
    void this.receiveLatest(hubId, lane, frame);
  }
  /** @brief Process the newest buffered state in a hub lane. */
  private async receiveLatest(
    hubId: string,
    lane: ReceiveLane,
    first: ReceivedState,
  ): Promise<void> {
    let frame: ReceivedState | undefined = first;
    while (frame) {
      try {
        await this.observe(hubId, lane, frame);
      } catch {
        this.diagnostics.warn(
          'observe',
          `Хаб ${hubId}, ошибка обработки снимка №${frame.state.sequence}`,
        );
      }
      frame = lane.pending;
      lane.pending = undefined;
    }
    this.receiving.delete(hubId);
  }
  /** @brief Reject superseded frames or retired sessions. */
  private isFresh(hubId: string, lane: ReceiveLane, frame: ReceivedState): boolean {
    return (
      this.ready &&
      this.generation === frame.generation &&
      !this.revoked.has(hubId) &&
      lane.sessionId === frame.state.sessionId &&
      performance.now() - frame.at <= (this.options.staleAfterMs ?? 15000)
    );
  }
  /** @brief Accept a current observation and update connection timing. */
  private async observe(hubId: string, lane: ReceiveLane, frame: ReceivedState): Promise<void> {
    if (!this.isFresh(hubId, lane, frame)) return;
    if (this.options.authorizeHub) {
      const started = performance.now();
      const allowed = await this.options.authorizeHub(hubId).catch(() => undefined);
      const ms = Math.round(performance.now() - started);
      if (!allowed || ms >= 2000) {
        const status =
          allowed === undefined
            ? 'ошибка PostgreSQL'
            : allowed
              ? 'медленный ответ'
              : 'доступ не подтверждён';
        this.diagnostics.warn(
          'access:' + hubId,
          `Хаб ${hubId}, проверка доступа за ${ms} мс, ${status}`,
          'DATABASE',
        );
      }
      if (!allowed) {
        const observation = this.observations.get(hubId);
        if (observation && frame.generation === this.generation) {
          observation.onlineSince = null;
          this.cancelHub(hubId, 'Не удалось подтвердить доступ хаба; команда не повторяется');
        }
        return;
      }
    }
    if (!this.isFresh(hubId, lane, frame)) return;
    const state = projectCloudState(frame.state);
    if (!state) {
      this.diagnostics.warn(
        'projection:' + hubId,
        `Хаб ${hubId}, снимок №${frame.state.sequence} не прошёл проверку, ${frame.bytes} Б`,
      );
      return;
    }
    if (!this.isFresh(hubId, lane, frame)) return;
    state.snapshot = recentSnapshot(state.snapshot);
    const previous = this.observations.get(hubId);
    const live = this.liveObservation(hubId, previous);
    if (!live) {
      const gap = previous ? ` после паузы ${Math.round(frame.at - previous.at)} мс` : '';
      this.diagnostics.info(
        `На связи хаб ${hubId}${gap}. Снимок №${state.sequence}, ${frame.bytes} Б`,
      );
    }
    if (previous?.state.sessionId === state.sessionId) {
      const gap = Math.round(frame.at - previous.at);
      const skipped = state.sequence - previous.state.sequence - 1;
      if (gap >= 6000 || skipped > 0)
        this.diagnostics.warn(
          'gap:' + hubId,
          `Хаб ${hubId}, интервал между принятыми снимками ${gap} мс. №${previous.state.sequence} → №${state.sequence}, пропущено ${skipped}, размер ${frame.bytes} Б`,
        );
    }
    const retired = previous?.retired ?? new Set<string>();
    if (previous && previous.state.sessionId !== frame.state.sessionId)
      retireSession(retired, previous.state.sessionId);
    for (const session of lane.retired) retireSession(retired, session);
    this.observations.set(hubId, {
      state,
      at: frame.at,
      bytes: frame.bytes,
      onlineSince: live?.onlineSince ?? frame.at,
      wall: frame.wall,
      counter: Math.max(
        previous && previous.state.sessionId === state.sessionId ? previous.counter : 0,
        state.requestSequence,
      ),
      retired,
    });
    if (this.options.onSnapshot)
      this.queueStorage(hubId, {
        online: true,
        sessionId: state.sessionId,
        lastSeenAt: frame.wall,
        snapshot: state.snapshot,
      });
  }
  /** @brief Retain the latest snapshot awaiting persistence. */
  private queueStorage(hubId: string, view: CloudHubView): void {
    const worker = this.persisting.get(hubId);
    if (worker) {
      worker.latest = view;
      return;
    }
    if (this.persisting.size >= ACTIVE_SNAPSHOT_LANES) {
      this.diagnostics.warn(
        'storage-capacity',
        `Хаб ${hubId}, все обработчики записи снимков заняты`,
        'DATABASE',
      );
      return;
    }
    const work = { latest: view };
    this.persisting.set(hubId, work);
    setImmediate(() => void this.storeLatest(hubId, work));
  }
  /** @brief Store coalesced snapshots while new frames arrive. */
  private async storeLatest(hubId: string, work: SnapshotWrite): Promise<void> {
    while (work.latest) {
      const view = work.latest;
      work.latest = undefined;
      const started = performance.now();
      try {
        await this.options.onSnapshot?.(hubId, structuredClone(view));
        const ms = Math.round(performance.now() - started);
        if (ms >= 2000)
          this.diagnostics.warn(
            'save-slow:' + hubId,
            `Хаб ${hubId}, сохранение снимка заняло ${ms} мс`,
            'DATABASE',
          );
      } catch {
        this.diagnostics.warn(
          'save:' + hubId,
          `Хаб ${hubId}, ошибка сохранения снимка`,
          'DATABASE',
        );
      }
    }
    this.persisting.delete(hubId);
  }
  /** @brief Validate and queue a request for a currently reachable hub. */
  async request(
    hubId: string,
    method: CloudMethod,
    path: string,
    body: Record<string, unknown> | undefined,
    actor: CloudActor,
    signal?: AbortSignal,
    authorizeAtSend?: () => Promise<CloudActor>,
    intent?: HubIntent,
  ): Promise<{ status: number; data: unknown }> {
    const startedAt = intent?.startedAt ?? performance.now();
    const expires = startedAt + (this.options.requestTimeoutMs ?? 10000);
    if (!cloudHubId(hubId) || !cloudPermitted(actor, method, path, body))
      throw new CloudBridgeError('Нет разрешения на эту операцию', 403);
    const initial = this.liveObservation(hubId);
    const onlineSince = initial?.onlineSince;
    // onlineSince changes on reconnect even if the hub retains its MQTT session ID.
    if (
      !initial ||
      onlineSince == null ||
      onlineSince > startedAt ||
      (intent && initial.state.sessionId !== intent.sessionId) ||
      signal?.aborted
    )
      throw new CloudBridgeError('Нет свежей связи с хабом. Команда не отправлена');
    if (this.options.authorizeHub && !(await this.options.authorizeHub(hubId)))
      throw new CloudBridgeError('Подключение хаба отозвано', 403);
    const row = this.liveObservation(hubId);
    if (
      !row ||
      row.onlineSince !== onlineSince ||
      row.state.sessionId !== initial.state.sessionId ||
      signal?.aborted
    )
      throw new CloudBridgeError('Нет свежей связи с хабом. Команда не отправлена');
    if (expires <= performance.now()) throw new CloudBridgeError('Запрос истёк до отправки');
    const camera = cameraRoute(method, path);
    const background = cloudBackgroundRead(method, path);
    const queues = this.requestQueues(background);
    const queue = queues.get(hubId) || [];
    const video = camera?.kind === 'stream' || cameraStreamRoute(method, path)?.kind === 'stop';
    const count = (entries: Entry[]) => entries.filter((entry) => entry.video === video).length;
    if (
      count(queue) >= (video ? 32 : 8) ||
      [...queues.values()].reduce((total, entries) => total + count(entries), 0) >=
        (video ? 256 : 128)
    )
      throw new CloudBridgeError('Хаб занят', 429);
    if (Buffer.byteLength(JSON.stringify(body ?? {})) > 48 * 1024)
      throw new CloudBridgeError('Слишком большой запрос', 413);
    return new Promise((resolve, reject) => {
      const entry: Entry = {
        hubId,
        sessionId: row.state.sessionId,
        onlineSince,
        id: randomUUID(),
        method,
        path,
        video,
        background,
        ...(body === undefined ? {} : { body: structuredClone(body) }),
        actor: structuredClone(actor),
        authorizeAtSend,
        sequence: 0,
        expires,
        dispatching: false,
        sent: false,
        resolve,
        reject,
        signal,
        timer: setTimeout(
          () =>
            this.fail(
              entry,
              new CloudBridgeError(
                entry.sent
                  ? 'Хаб не подтвердил результат. Повтора нет; обновите состояние'
                  : 'Запрос истёк до отправки',
                entry.sent ? 504 : 503,
                entry.sent && entry.method !== 'GET',
              ),
            ),
          expires - performance.now(),
        ),
        cancel: () =>
          this.fail(
            entry,
            new CloudBridgeError(
              'Запрос отменён; проверьте актуальное состояние',
              499,
              entry.sent && entry.method !== 'GET',
            ),
          ),
      };
      queue.push(entry);
      queues.set(hubId, queue);
      signal?.addEventListener('abort', entry.cancel, { once: true });
      if (queue.length === 1) void this.dispatch(entry);
    });
  }
  /** @brief Select the background or interactive request queue. */
  private requestQueues(background: boolean): Map<string, Entry[]> {
    return background ? this.backgroundQueues : this.queues;
  }
  /** @brief Recheck authorization before sending a queued operation. */
  private async dispatch(entry: Entry): Promise<void> {
    const queues = this.requestQueues(entry.background);
    if (entry.dispatching || queues.get(entry.hubId)?.[0] !== entry) return;
    entry.dispatching = true;
    let actor = entry.actor;
    if (entry.authorizeAtSend) {
      try {
        actor = await entry.authorizeAtSend();
      } catch (error) {
        this.fail(
          entry,
          error instanceof CloudError || error instanceof CloudBridgeError
            ? new CloudBridgeError(error.message, error.statusCode)
            : new CloudBridgeError('Не удалось проверить доступ. Запрос не отправлен'),
        );
        return;
      }
    }
    // A disconnect, queue deadline or cancellation may have removed the entry while authorizing.
    if (queues.get(entry.hubId)?.[0] !== entry) return;
    if (
      actor.userId !== entry.actor.userId ||
      !cloudPermitted(actor, entry.method, entry.path, entry.body)
    ) {
      this.fail(entry, new CloudBridgeError('Недостаточно прав для этого действия', 403));
      return;
    }
    const row = this.liveObservation(entry.hubId),
      remaining = Math.floor(entry.expires - performance.now());
    if (
      !this.client?.connected ||
      !this.ready ||
      !row ||
      row.state.sessionId !== entry.sessionId ||
      row.onlineSince !== entry.onlineSince ||
      remaining < 250
    ) {
      this.fail(entry, new CloudBridgeError('Хаб недоступен или срок запроса истёк до отправки'));
      return;
    }
    entry.sequence = ++row.counter;
    const request: CloudRequest = {
      version: 1,
      id: entry.id,
      hubId: entry.hubId,
      sessionId: entry.sessionId,
      sequence: entry.sequence,
      expiresAtUptimeMs: row.state.uptimeMs + Math.floor(performance.now() - row.at) + remaining,
      method: entry.method,
      path: entry.path,
      ...(entry.body === undefined ? {} : { body: entry.body }),
      actor,
    };
    entry.sent = true;
    this.client.publish(
      `${CLOUD_TOPIC_PREFIX}/${entry.hubId}/request`,
      JSON.stringify(request),
      {
        qos: 0,
        retain: false,
        properties: { messageExpiryInterval: Math.max(1, Math.ceil(remaining / 1000)) },
      },
      (error) => {
        if (error)
          this.fail(
            entry,
            new CloudBridgeError(
              'Отправка не подтверждена; результат неизвестен',
              503,
              entry.method !== 'GET',
            ),
          );
      },
    );
  }
  /** @brief Correlate a hub reply with a pending exchange. */
  private reply(hubId: string, value: unknown): void {
    if (!cloudObject(value)) return;
    const entry = [this.queues.get(hubId)?.[0], this.backgroundQueues.get(hubId)?.[0]].find(
      (pending) => pending?.id === value.id,
    );
    if (
      !entry?.sent ||
      value.version !== 1 ||
      value.hubId !== hubId ||
      value.sessionId !== entry.sessionId ||
      value.sequence !== entry.sequence ||
      !Number.isInteger(value.status) ||
      Number(value.status) < 200 ||
      Number(value.status) > 599 ||
      !('data' in value)
    )
      return;
    if (performance.now() >= entry.expires) {
      this.fail(
        entry,
        new CloudBridgeError('Ответ пришёл после срока. Повтора нет', 504, entry.method !== 'GET'),
      );
      return;
    }
    this.remove(entry);
    entry.resolve({ status: Number(value.status), data: value.data });
  }
  /** @brief Detach an exchange from its queue and timeout. */
  private remove(entry: Entry): void {
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.cancel);
    const queues = this.requestQueues(entry.background);
    const queue = queues.get(entry.hubId);
    if (!queue) return;
    const index = queue.indexOf(entry);
    if (index < 0) return;
    queue.splice(index, 1);
    if (!queue.length) queues.delete(entry.hubId);
    else if (index === 0) {
      const next = queue[0];
      queueMicrotask(() => {
        void this.dispatch(next);
      });
    }
  }
  /** @brief Reject a pending exchange and release its resources. */
  private fail(entry: Entry, error: Error): void {
    if (!this.requestQueues(entry.background).get(entry.hubId)?.includes(entry)) return;
    this.remove(entry);
    entry.reject(error);
  }
  /** @brief Fail all outstanding operations for one hub. */
  private cancelHub(hubId: string, message: string): void {
    for (const queues of [this.queues, this.backgroundQueues]) {
      const rows = queues.get(hubId);
      if (!rows) continue;
      queues.delete(hubId);
      for (const row of rows) {
        clearTimeout(row.timer);
        row.signal?.removeEventListener('abort', row.cancel);
        row.reject(new CloudBridgeError(message, 503, row.sent && row.method !== 'GET'));
      }
    }
  }
}
