/**
 * @file uplink.ts
 * @brief Outbound cloud uplink. PLC traffic and autonomous logic remain entirely local.
 */
import { LinkDiagnostics, mqttErrorCode } from '../../shared/node/link-diagnostics.js';
import { dispatchHubRoute } from '../control-routes.js';
import mqtt, { type MqttClient } from 'mqtt';
import { randomUUID, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CLOUD_MAX_PACKET,
  CLOUD_TOPIC_PREFIX,
  cloudHubId,
  cloudObject,
  cloudPermitted,
  cloudBackgroundRead,
  type CloudReply,
  type CloudRequest,
  type HubCloudView,
} from '../../shared/cloud.js';
import { HubControl } from '../control.js';
import { HubCloudStore, HubCloudError, checkedCloudOrigin } from './store.js';
import { cloudActivityActor, withActivity } from '../activity-context.js';
import { projectCloudState } from '../../shared/public-snapshot.js';
import {
  CAMERA_STREAM_FAILURE,
  cameraMediaType,
  cameraRoute,
  type CameraArchiveDownloadUpload,
  type CameraMediaUpload,
} from '../../shared/cameras.js';

interface Context {
  generation: number;
  sessionId: string;
  client: MqttClient;
  abort: AbortController;
  ready: boolean;
  sequence: number;
  lastPublication?: { at: number; sequence: number; bytes: number };
  requestSequence: number;
  pending: number;
  chain: Promise<void>;
  pendingBackground: number;
  backgroundChain: Promise<void>;
  inFlight: Set<string>;
  cache: Map<string, { signature: string; reply: CloudReply }>;
}
export interface HubCloudOptions {
  allowInsecureLoopback?: boolean;
  request?: typeof fetch;
  publishIntervalMs?: number;
}
/** Receive a bounded secret-bearing enrollment response; never propagate fetch URL errors. */
async function responseJson(response: Response, maximum = 65536): Promise<unknown> {
  if (!response.body) throw new HubCloudError('Облако вернуло пустой ответ', 502);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw new HubCloudError('Слишком большой ответ облака', 502);
      }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } finally {
    reader.releaseLock();
  }
}
/** @brief Maintain the outbound hub session and dispatch authenticated cloud operations. */
export class HubCloud {
  private readonly diagnostics = new LinkDiagnostics('CLOUD');
  private context: Context | null = null;
  private generation = 0;
  private readonly began = performance.now();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly publishIntervalMs: number;
  private changingLink = false;
  private readonly request: typeof fetch;
  private status: HubCloudView['status'] = {
    state: 'disabled',
    error: null,
    lastConnectedAt: null,
    lastPublishedAt: null,
  };
  /** @brief Select the transport and publication cadence for this hub. */
  constructor(
    private readonly store: HubCloudStore,
    private readonly control: HubControl,
    private readonly options: HubCloudOptions = {},
  ) {
    this.request = options.request || fetch;
    this.publishIntervalMs = options.publishIntervalMs ?? 2000;
  }
  /** @brief Return monotonic hub uptime for the uplink protocol. */
  private uptime(): number {
    return Math.floor(performance.now() - this.began);
  }
  /** @brief Build a current public snapshot. */
  snapshot(): HubCloudView {
    return {
      config: this.store.publicConfig(),
      status: this.store.error
        ? { ...this.status, state: 'error', error: this.store.error }
        : { ...this.status },
    };
  }
  /** @brief Expose the active outbound connection identity. */
  sessionId(): string | null {
    return this.status.state === 'online' && this.context?.ready ? this.context.sessionId : null;
  }
  /** @brief Connect the hub to its configured broker endpoint. */
  start(): void {
    this.reload();
  }
  /** @brief Check that asynchronous work still owns the live connection. */
  private current(context: Context): boolean {
    return (
      this.context === context &&
      context.generation === this.generation &&
      !context.abort.signal.aborted &&
      this.store.privateConfig().enabled
    );
  }
  /** @brief Invalidate a superseded connection and pending requests. */
  private async retire(): Promise<void> {
    this.diagnostics.stop();
    this.generation++;
    const context = this.context;
    this.context = null;
    context?.abort.abort();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (context)
      await new Promise<void>((resolve) => context.client.end(true, {}, () => resolve()));
  }
  /** @brief Shut down the outbound cloud connection. */
  async stop(): Promise<void> {
    await this.retire();
    this.status.state = 'disabled';
  }
  /** @brief Apply saved cloud link changes to the running client. */
  reload(): void {
    // Abort synchronously before creating a replacement client, even when the old end callback is delayed.
    this.generation++;
    const old = this.context;
    this.context = null;
    old?.abort.abort();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    old?.client.end(true);
    this.diagnostics.stop();
    const config = this.store.privateConfig();
    this.status = {
      state: this.store.error ? 'error' : 'disabled',
      error: this.store.error,
      lastConnectedAt: null,
      lastPublishedAt: null,
    };
    if (!config.enabled || !config.claim || this.store.error) return;
    this.diagnostics.start();
    const credentials = config.claim.broker;
    this.status.state = 'connecting';
    const client = mqtt.connect(credentials.brokerUrl, {
      protocolVersion: 5,
      clientId: config.claim.hubId,
      username: credentials.username,
      password: credentials.password,
      clean: true,
      queueQoSZero: false,
      reconnectPeriod: 2000,
      resubscribe: false, // The connect handler waits for this session's SUBACK.
      connectTimeout: 10000,
      rejectUnauthorized: true,
      ...(credentials.ca ? { ca: credentials.ca } : {}),
      properties: { sessionExpiryInterval: 0, maximumPacketSize: CLOUD_MAX_PACKET },
    });
    const context: Context = {
      generation: this.generation,
      sessionId: '',
      client,
      abort: new AbortController(),
      ready: false,
      sequence: 0,
      requestSequence: 0,
      pending: 0,
      chain: Promise.resolve(),
      pendingBackground: 0,
      backgroundChain: Promise.resolve(),
      inFlight: new Set(),
      cache: new Map(),
    };
    this.context = context;
    let offlineSince: number | undefined;
    const offline = () => {
      if (!this.current(context)) return;
      // MQTT.js can emit both offline and close for the same interruption.
      if (offlineSince === undefined) {
        offlineSince = this.uptime();
        const last = context.lastPublication;
        const detail = last
          ? ` Последняя отправка №${last.sequence}, ${last.bytes} Б, ${offlineSince - last.at} мс назад.`
          : ' Успешных отправок не было.';
        this.diagnostics.warn('offline', 'Соединение с облачным брокером закрыто.' + detail);
      }
      context.ready = false;
      context.abort.abort();
      context.abort = new AbortController();
      context.sessionId = '';
      context.inFlight.clear();
      context.cache.clear();
      context.requestSequence = 0;
      this.status = {
        ...this.status,
        state: 'connecting',
        error: 'Связь с облаком потеряна. Локальное управление продолжает работать.',
      };
    };
    client.on('offline', offline);
    client.on('close', offline);
    client.on('disconnect', ({ reasonCode }) => {
      if (this.current(context))
        this.diagnostics.warn(
          'disconnect',
          `Облачный брокер прислал MQTT DISCONNECT, код ${reasonCode ?? 0}`,
        );
    });
    client.on('error', (error) => {
      if (!this.current(context)) return;
      this.diagnostics.warn(
        'mqtt-error',
        `Ошибка связи с облачным брокером, код ${mqttErrorCode(error)}`,
      );
      this.status = {
        ...this.status,
        state: 'error',
        error: 'Не удалось подключиться к облачному брокеру',
      };
    });
    client.on('connect', () => {
      if (!this.current(context)) return;
      context.sessionId = randomUUID();
      context.sequence = 0;
      context.lastPublication = undefined;
      context.requestSequence = 0;
      context.cache.clear();
      client.subscribe(
        `${CLOUD_TOPIC_PREFIX}/${config.claim!.hubId}/request`,
        { qos: 0, rap: true, rh: 2 },
        (error, grants) => {
          if (!this.current(context)) return;
          context.ready = !error && grants?.length === 1 && grants[0].qos <= 2;
          if (!context.ready) {
            const code = error ? mqttErrorCode(error) : (grants?.[0]?.qos ?? 'нет ответа');
            this.diagnostics.warn(
              'subscribe',
              `Брокер не разрешил канал управления хабом, код ${code}`,
            );
            this.status = {
              ...this.status,
              state: 'error',
              error: 'Брокер не разрешил канал управления хабом',
            };
            return;
          }
          this.status = {
            state: 'online',
            error: null,
            lastConnectedAt: new Date().toISOString(),
            lastPublishedAt: null,
          };
          this.diagnostics.info(
            offlineSince === undefined
              ? 'Хаб подключён к облаку'
              : `Связь с облаком восстановлена после ${this.uptime() - offlineSince} мс простоя`,
          );
          offlineSince = undefined;
          this.publish(context, 'hello');
        },
      );
    });
    client.on('message', (topic, payload, packet) => {
      if (
        !this.current(context) ||
        !context.ready ||
        packet.retain ||
        topic !== `${CLOUD_TOPIC_PREFIX}/${config.claim!.hubId}/request` ||
        payload.length > 64 * 1024
      )
        return;
      let value: unknown;
      try {
        value = JSON.parse(payload.toString());
      } catch {
        return;
      }
      if (!cloudObject(value)) return;
      this.receive(context, value as unknown as CloudRequest);
    });
    this.timer = setInterval(() => this.publish(context, 'state'), this.publishIntervalMs).unref();
  }
  /** @brief Publish the latest eligible state observation. */
  private publish(context: Context, kind: 'hello' | 'state'): void {
    const config = this.store.privateConfig();
    if (
      !this.current(context) ||
      !context.ready ||
      !context.client.connected ||
      !config.claim ||
      !context.sessionId
    )
      return;
    const snapshot = this.control.overview();
    // Full history is fetched explicitly. Periodic WAN snapshots keep a bounded recent summary.
    snapshot.commands = snapshot.commands.slice(0, 30);
    snapshot.outages = snapshot.outages?.slice(0, 30);
    snapshot.scenes.runs = snapshot.scenes.runs
      .slice(0, 5)
      .map((run) => ({ ...run, results: run.results.slice(0, 128) }));
    const state = projectCloudState({
      version: 1,
      hubId: config.claim.hubId,
      sessionId: context.sessionId,
      sequence: ++context.sequence,
      uptimeMs: this.uptime(),
      requestSequence: context.requestSequence,
      snapshot,
    });
    if (!state) {
      this.diagnostics.warn(
        'invalid',
        `Снимок №${context.sequence} не прошёл проверку, отправка пропущена`,
      );
      return;
    }
    const { sequence, sessionId } = state;
    let encoded = JSON.stringify(state);
    const originalBytes = Buffer.byteLength(encoded);
    let bytes = originalBytes;
    if (bytes > CLOUD_MAX_PACKET) {
      state.snapshot.scenes.runs = [];
      state.snapshot.commands = [];
      state.snapshot.outages = [];
      state.snapshot.cloudTruncated = true;
      encoded = JSON.stringify(state);
      bytes = Buffer.byteLength(encoded);
    }
    if (bytes > CLOUD_MAX_PACKET) {
      state.snapshot.devices = state.snapshot.devices.slice(0, 32);
      state.snapshot.scenes.definitions = state.snapshot.scenes.definitions.slice(0, 8);
      encoded = JSON.stringify(state);
      bytes = Buffer.byteLength(encoded);
    }
    if (bytes > CLOUD_MAX_PACKET) {
      this.diagnostics.warn(
        'oversized',
        `Снимок №${sequence} пропущен. После сокращения ${bytes} Б из ${originalBytes} Б, лимит ${CLOUD_MAX_PACKET} Б`,
      );
      return;
    }
    if (originalBytes > CLOUD_MAX_PACKET)
      this.diagnostics.warn(
        'truncated',
        `Снимок №${sequence} сокращён с ${originalBytes} до ${bytes} Б`,
      );
    const last = context.lastPublication;
    if (last) {
      const gap = this.uptime() - last.at;
      if (gap >= 3 * this.publishIntervalMs)
        this.diagnostics.warn(
          'gap',
          `Пауза между отправками ${gap} мс. Снимок №${sequence}, ${bytes} Б`,
        );
    }
    context.client.publish(
      `${CLOUD_TOPIC_PREFIX}/${config.claim.hubId}/${kind}`,
      encoded,
      { qos: 0, retain: false, properties: { messageExpiryInterval: 10 } },
      (error) => {
        if (!this.current(context) || context.sessionId !== sessionId) return;
        if (error) {
          this.diagnostics.warn(
            'publish',
            `Снимок №${sequence}, ${bytes} Б не отправлен, код ${mqttErrorCode(error)}`,
          );
          return;
        }
        context.lastPublication = { at: this.uptime(), sequence, bytes };
        this.status.lastPublishedAt = new Date().toISOString();
      },
    );
  }
  /** @brief Validate an incoming operation against the current session. */
  private receive(context: Context, request: CloudRequest): void {
    const config = this.store.privateConfig();
    if (
      !config.claim ||
      request.version !== 1 ||
      request.hubId !== config.claim.hubId ||
      request.sessionId !== context.sessionId ||
      typeof request.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(request.id) ||
      !Number.isInteger(request.sequence) ||
      request.sequence < 1 ||
      request.sequence > 0xffffffff ||
      !Number.isSafeInteger(request.expiresAtUptimeMs) ||
      !cloudObject(request.actor) ||
      typeof request.actor.userId !== 'string' ||
      request.actor.userId.length > 128 ||
      (request.actor.source !== undefined &&
        (request.actor.source !== 'telegram' || !/^[1-9]\d{0,15}$/.test(request.actor.userId))) ||
      (request.actor.displayName !== undefined &&
        (typeof request.actor.displayName !== 'string' ||
          request.actor.displayName.length > 128)) ||
      !cloudPermitted(request.actor, request.method, request.path, request.body)
    )
      return;
    const background = cloudBackgroundRead(request.method, request.path);
    const signature = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const existing = context.cache.get(request.id);
    if (existing) {
      if (existing.signature === signature) this.respond(context, existing.reply);
      return;
    }
    if (
      context.inFlight.has(request.id) ||
      (background ? context.pendingBackground >= 2 : context.pending >= 8)
    )
      return;
    const remaining = request.expiresAtUptimeMs - this.uptime();
    if (request.sequence <= context.requestSequence || remaining < 250 || remaining > 15000) {
      this.finishRequest(context, this.expired(request), signature, background);
      return;
    }
    // Both queues share a wire sequence. Admit in MQTT arrival order before either queue runs.
    context.requestSequence = request.sequence;
    context.inFlight.add(request.id);
    const connectionSignal = context.abort.signal;
    const pending = background ? 'pendingBackground' : 'pending';
    const chain = background ? 'backgroundChain' : 'chain';
    context[pending]++;
    context[chain] = context[chain]
      .then(() => this.consume(context, request, connectionSignal, config.url, signature))
      .catch(() => {})
      .finally(() => {
        context[pending]--;
        if (!connectionSignal.aborted) context.inFlight.delete(request.id);
      });
  }
  /** @brief Check operation expiry using the hub uptime. */
  private expired(request: CloudRequest): CloudReply {
    return {
      version: 1,
      id: request.id,
      hubId: request.hubId,
      sessionId: request.sessionId,
      sequence: request.sequence,
      status: 409,
      data: { error: 'Запрос устарел или не соответствует текущей сессии' },
    };
  }
  /** @brief Handle an accepted operation within its remaining deadline. */
  private async consume(
    context: Context,
    request: CloudRequest,
    connectionSignal: AbortSignal,
    origin: string,
    signature: string,
  ): Promise<void> {
    const session = request.sessionId;
    const live = () =>
      this.current(context) &&
      context.ready &&
      context.sessionId === session &&
      !connectionSignal.aborted;
    if (!live()) return;
    const camera = cameraRoute(request.method, request.path)?.kind;
    const remaining = request.expiresAtUptimeMs - this.uptime();
    let reply: CloudReply;
    if (remaining < 250) {
      reply = this.expired(request);
    } else {
      const timeout = AbortSignal.timeout(Math.max(1, remaining));
      const signal = AbortSignal.any([connectionSignal, timeout]);
      try {
        if (!live() || signal.aborted) return;
        const actor = cloudActivityActor(request.actor.userId, request.actor.displayName);
        if (request.actor.source === 'telegram') actor.source = 'telegram';
        const result = await withActivity({ actor }, () =>
          dispatchHubRoute(this.control, request.method, request.path, request.body || {}, {
            actor: request.actor,
            signal,
            remainingMs: remaining,
            deadline: this.began + request.expiresAtUptimeMs,
            ...(camera === 'stream' && {
              cameraUpload: this.cameraUploader(origin, connectionSignal),
            }),
            ...(camera === 'archive-download' && {
              cameraArchiveDownloadUpload: this.cameraArchiveDownloadUploader(
                origin,
                connectionSignal,
              ),
            }),
          }),
        );
        reply = {
          version: 1,
          id: request.id,
          hubId: request.hubId,
          sessionId: session,
          sequence: request.sequence,
          status: result.status,
          data: result.data,
        };
      } catch (error) {
        const failure = error as { statusCode?: number; message?: string };
        reply = {
          version: 1,
          id: request.id,
          hubId: request.hubId,
          sessionId: session,
          sequence: request.sequence,
          status: failure.statusCode || 503,
          data: {
            error:
              failure.statusCode && failure.statusCode < 500
                ? failure.message
                : 'Хаб не подтвердил операцию',
          },
        };
      }
    }
    if (!live()) return;
    this.finishRequest(
      context,
      reply,
      signature,
      cloudBackgroundRead(request.method, request.path),
    );
  }
  /** @brief Release the request’s pending state and timer. */
  private finishRequest(
    context: Context,
    reply: CloudReply,
    signature: string,
    background: boolean,
  ): void {
    // Private configuration/backup replies stay only in this bounded RAM duplicate cache, never telemetry.
    // Skip transient LAN results and snapshots. The sequence check rejects an old request.
    if (Buffer.byteLength(JSON.stringify(reply)) > CLOUD_MAX_PACKET)
      reply = {
        ...reply,
        status: 413,
        data: { error: 'Ответ слишком велик. Запросите меньшую часть истории.' },
      };
    if (!background) {
      context.cache.set(reply.id, { signature, reply });
      while (context.cache.size > 16) context.cache.delete(context.cache.keys().next().value!);
    }
    this.respond(context, reply);
    this.publish(context, 'state');
  }
  /** @brief Bind camera segment delivery to the current cloud connection. */
  private cameraUploader(origin: string, connectionSignal: AbortSignal): CameraMediaUpload {
    return async (id, ticket, filename, content, signal) => {
      if (connectionSignal.aborted) throw new HubCloudError('Облачная сессия завершена', 410);
      const failed = filename === CAMERA_STREAM_FAILURE;
      const response = await this.request(
        `${origin}/api/v1/camera-media/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`,
        {
          method: failed ? 'POST' : 'PUT',
          headers: {
            Authorization: 'Bearer ' + ticket,
            ...(!failed && { 'Content-Type': cameraMediaType(filename) }),
          },
          body: failed ? undefined : Buffer.from(content),
          redirect: 'error',
          signal: AbortSignal.any([signal, connectionSignal, AbortSignal.timeout(6000)]),
        },
      );
      await response.body?.cancel();
      if (!response.ok) throw new HubCloudError('Облако не приняло сегмент видео', response.status);
    };
  }
  /** @brief Bind archive chunk delivery to the current connection. */
  private cameraArchiveDownloadUploader(
    origin: string,
    connectionSignal: AbortSignal,
  ): CameraArchiveDownloadUpload {
    return async (id, ticket, { filename, size, offset, content }, signal) => {
      const uploadSignal = AbortSignal.any([
        signal,
        connectionSignal,
        AbortSignal.timeout(110_000),
      ]);
      uploadSignal.throwIfAborted();
      const response = await this.request(
        `${origin}/api/v1/camera-downloads/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + ticket,
            'Content-Type': 'video/mp2t',
            'X-FCPLCn-Archive-Name': filename,
            'X-FCPLCn-Archive-Size': String(size),
            'X-FCPLCn-Archive-Offset': String(offset),
          },
          body: Buffer.from(content),
          redirect: 'error',
          signal: uploadSignal,
        },
      );
      await response.body?.cancel();
      if (!response.ok)
        throw new HubCloudError('Облако не приняло фрагмент записи', response.status);
    };
  }
  /** @brief Publish a correlated response for the active session. */
  private respond(context: Context, reply: CloudReply): void {
    if (
      !this.current(context) ||
      !context.ready ||
      !context.client.connected ||
      reply.sessionId !== context.sessionId
    )
      return;
    context.client.publish(`${CLOUD_TOPIC_PREFIX}/${reply.hubId}/reply`, JSON.stringify(reply), {
      qos: 0,
      retain: false,
      properties: { messageExpiryInterval: 10 },
    });
  }
  /** @brief Reject overlapping link changes while a claim or revocation is in flight. */
  private requireIdleLink(): void {
    if (this.changingLink)
      throw new HubCloudError('Дождитесь завершения изменения привязки к облаку', 409);
  }
  /** @brief Apply revised cloud endpoint settings. */
  update(body: unknown): HubCloudView {
    this.requireIdleLink();
    this.store.update(body);
    this.reload();
    return this.snapshot();
  }
  /** @brief Complete a pairing request and reload the uplink. */
  async pair(body: unknown): Promise<HubCloudView> {
    this.requireIdleLink();
    if (this.store.error) throw new HubCloudError(this.store.error, 503);
    if (
      !cloudObject(body) ||
      Object.keys(body).some((key) => !['url', 'code', 'name'].includes(key)) ||
      typeof body.code !== 'string' ||
      !/^[A-Za-z0-9_-]{6,128}$/.test(body.code) ||
      (body.name !== undefined && (typeof body.name !== 'string' || body.name.length > 96))
    )
      throw new HubCloudError('Укажите адрес облака и одноразовый код');
    const config = this.store.privateConfig();
    if (config.claim)
      throw new HubCloudError('Хаб уже привязан. Сначала отключите прежнюю привязку.', 409);
    const origin = checkedCloudOrigin(body.url, this.options.allowInsecureLoopback);
    const claimProof = this.store.stagePairing(origin, body.code);
    const binding = {
      code: body.code,
      installationId: config.installationId,
      name: body.name || config.name,
    };
    const post = (claim: typeof binding & { claimProof?: string }) =>
      this.request(origin + '/api/v1/hubs/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(claim),
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      });
    this.changingLink = true;
    try {
      let response = await post({ ...binding, claimProof });
      // Older clouds reject extra fields before provisioning. Fall back only to that
      // precise validation response with otherwise valid legacy fields.
      if (
        response.status === 400 &&
        /^[0-9A-Fa-f-]{20,24}$/.test(binding.code) &&
        /^[A-Za-z0-9_-]{16,128}$/.test(binding.installationId) &&
        binding.name.trim() &&
        Buffer.byteLength(binding.name) <= 96 &&
        !/[\x00-\x1f\x7f]/.test(binding.name)
      ) {
        const rejected = await responseJson(response, 1024).catch(() => null);
        if (
          cloudObject(rejected) &&
          Object.keys(rejected).length === 1 &&
          rejected.error === 'Укажите код привязки и идентификатор хаба'
        )
          response = await post(binding);
      }
      if (response.status >= 500)
        throw new HubCloudError('Не удалось подтвердить привязку. Повторите с тем же кодом.', 503);
      if (!response.ok)
        throw new HubCloudError(
          response.status === 409
            ? 'Код уже использован или у дома есть другой хаб'
            : response.status === 429
              ? 'Слишком много попыток привязки. Повторите позже.'
              : 'Код привязки отклонён или истёк',
          response.status === 429 ? 429 : 400,
        );
      const claim = await responseJson(response);
      this.store.pair(origin, claim, typeof body.name === 'string' ? body.name : config.name);
      this.reload();
      return this.snapshot();
    } catch (error) {
      if (error instanceof HubCloudError) throw error;
      throw new HubCloudError('Не удалось связаться с облаком. Проверьте адрес и сертификат.', 503);
    } finally {
      this.changingLink = false;
    }
  }
  /** @brief Revoke only the link the operator confirmed, even across a concurrent re-pair. */
  async disconnect(body: unknown): Promise<HubCloudView> {
    this.requireIdleLink();
    if (this.store.error) throw new HubCloudError(this.store.error, 503);
    if (
      !cloudObject(body) ||
      Object.keys(body).some((key) => !['baseRevision', 'hubId'].includes(key)) ||
      !Number.isSafeInteger(body.baseRevision) ||
      !cloudHubId(body.hubId)
    )
      throw new HubCloudError('Обновите страницу и подтвердите удаление привязки заново.');
    this.changingLink = true;
    try {
      const config = this.store.privateConfig();
      // Check before stopping MQTT or contacting the cloud. The store checks again on commit.
      if (config.revision !== body.baseRevision || config.claim?.hubId !== body.hubId)
        throw new HubCloudError('Привязка изменилась. Проверьте текущее подключение.', 409);
      await this.retire();
      let revoked: boolean;
      try {
        const response = await this.request(config.url + '/api/v1/hubs/disconnect', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + config.claim.broker.password,
          },
          body: JSON.stringify({
            hubId: config.claim.hubId,
            installationId: config.installationId,
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        revoked = response.ok;
      } catch {
        revoked = false;
      }
      this.store.disconnect(config);
      this.status = {
        state: 'disabled',
        error: revoked
          ? null
          : 'Локально отключено. Облако не подтвердило отзыв; удалите хаб в облачной панели.',
        lastConnectedAt: null,
        lastPublishedAt: null,
      };
      return this.snapshot();
    } finally {
      this.changingLink = false;
    }
  }
}
