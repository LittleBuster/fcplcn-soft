/**
 * @file broker.ts
 * @brief Live Mosquitto dynamic-security provisioning; credentials are individual and revocable.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import mqtt, { type MqttClient } from 'mqtt';
import { cloudHubId, type CloudBrokerCredentials } from '../../hub/shared/cloud.js';

export interface BrokerAdminOptions {
  brokerUrl: string;
  username: string;
  password: string;
  ca?: string;
  publicBrokerUrl: string;
  publicCa?: string;
  allowInsecureLoopback?: boolean;
}
/** @brief Validate a broker endpoint against the configured connection policy. */
export function checkedBrokerUrl(value: string, allowInsecureLoopback = false): string {
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search || url.pathname)
    throw new Error('Некорректный адрес облачного брокера');
  if (
    url.protocol !== 'mqtts:' &&
    !(
      allowInsecureLoopback &&
      url.protocol === 'mqtt:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    )
  )
    throw new Error('Облачное MQTT-соединение требует TLS');
  return value;
}
/** @brief Manage per-hub broker access through the administrative channel. */
export class BrokerAdmin {
  private client: MqttClient | null = null;
  private ready = false;
  private readonly pending = new Map<
    string,
    {
      resolve(): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
      absent?: string;
    }
  >();
  /** @brief Validate both the service endpoint and the URL advertised to hubs. */
  constructor(private readonly options: BrokerAdminOptions) {
    checkedBrokerUrl(options.brokerUrl, options.allowInsecureLoopback);
    checkedBrokerUrl(options.publicBrokerUrl, options.allowInsecureLoopback);
  }
  /** @brief Report the broker administration connection state. */
  get isReady(): boolean {
    return this.ready && this.client?.connected === true;
  }
  /** @brief Open the administrative broker channel. */
  async start(): Promise<void> {
    if (this.client) return;
    const client = mqtt.connect(this.options.brokerUrl, {
      protocolVersion: 5,
      clean: true,
      queueQoSZero: false,
      reconnectPeriod: 1000,
      resubscribe: false, // The connect handler waits for this session's SUBACK.
      clientId: 'fcplcn-cloud-admin-' + randomUUID(),
      username: this.options.username,
      password: this.options.password,
      rejectUnauthorized: true,
      ...(this.options.ca ? { ca: this.options.ca } : {}),
      properties: { sessionExpiryInterval: 0 },
      connectTimeout: 10000,
    });
    this.client = client;
    client.on('message', (topic, payload, packet) => {
      if (
        this.client !== client ||
        topic !== '$CONTROL/dynamic-security/v1/response' ||
        packet.retain ||
        payload.length > 65536
      )
        return;
      try {
        const response = JSON.parse(payload.toString()) as {
          responses?: { correlationData?: string; error?: string }[];
        };
        for (const row of response.responses || []) {
          const pending = row.correlationData && this.pending.get(row.correlationData);
          if (!pending) continue;
          this.pending.delete(row.correlationData!);
          clearTimeout(pending.timer);
          if (row.error && row.error !== pending.absent)
            pending.reject(new Error('Брокер отклонил изменение прав подключения'));
          else pending.resolve();
        }
      } catch {
        /* Uncorrelated malformed admin replies cannot resolve a provisioning operation. */
      }
    });
    const disconnected = () => {
      if (this.client !== client) return;
      this.ready = false;
      for (const row of this.pending.values()) {
        clearTimeout(row.timer);
        row.reject(new Error('Брокер не подтвердил изменение прав; результат неизвестен'));
      }
      this.pending.clear();
    };
    client.on('offline', disconnected);
    client.on('close', disconnected);
    client.on('error', () => {});
    client.on('connect', () => {
      client.subscribe(
        '$CONTROL/dynamic-security/v1/response',
        { qos: 0, rap: true, rh: 2 },
        (error, grants) => {
          if (this.client === client && client.connected)
            this.ready = !error && grants?.length === 1 && grants[0].qos <= 2;
        },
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
          reject(new Error('Облачный брокер не готов к выдаче подключений'));
        }
      }, 20);
    });
  }
  /** @brief Release the broker administration client. */
  async stop(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.ready = false;
    for (const row of this.pending.values()) {
      clearTimeout(row.timer);
      row.reject(new Error('Служба брокера остановлена'));
    }
    this.pending.clear();
    if (client) await new Promise<void>((resolve) => client.end(true, {}, () => resolve()));
  }
  /** @brief Submit a broker command and handle expected missing entries. */
  private command(command: Record<string, unknown>, absent?: string): Promise<void> {
    const client = this.client;
    if (!client?.connected || !this.ready)
      return Promise.reject(new Error('Облачный брокер недоступен'));
    if (this.pending.size >= 128)
      return Promise.reject(new Error('Служба управления брокером занята'));
    const id = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Брокер не подтвердил изменение прав; результат неизвестен'));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer, absent });
      client.publish(
        '$CONTROL/dynamic-security/v1',
        JSON.stringify({ commands: [{ ...command, correlationData: id }] }),
        { qos: 0, retain: false, properties: { messageExpiryInterval: 8 } },
        (error) => {
          if (!error || !this.pending.has(id)) return;
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new Error('Изменение прав брокера не отправлено'));
        },
      );
    });
  }
  /** @brief Provision an individual broker identity for the paired hub. */
  async provision(
    hubId: string,
    password = randomBytes(32).toString('base64url'),
  ): Promise<CloudBrokerCredentials> {
    if (!cloudHubId(hubId)) throw new Error('Некорректный идентификатор хаба');
    const prefix = `fcplcn-cloud/v1/hubs/${hubId}`,
      role = 'fcplcn-hub-' + hubId;
    // Mosquitto 2.0 dynamic-security does not expand %u. Literal per-hub ACLs also prevent wildcard escalation.
    await this.command({
      command: 'createRole',
      rolename: role,
      acls: [
        ...['hello', 'state', 'reply'].map((part) => ({
          acltype: 'publishClientSend',
          topic: `${prefix}/${part}`,
          allow: true,
          priority: 1,
        })),
        { acltype: 'publishClientReceive', topic: `${prefix}/request`, allow: true, priority: 1 },
        { acltype: 'subscribeLiteral', topic: `${prefix}/request`, allow: true, priority: 1 },
        { acltype: 'unsubscribeLiteral', topic: `${prefix}/request`, allow: true, priority: 1 },
      ],
    });
    await this.command({
      command: 'createClient',
      username: hubId,
      password,
      clientid: hubId,
      roles: [{ rolename: role, priority: 1 }],
    });
    return this.credentials(hubId, password);
  }
  /** @brief Return the connection parameters assigned to this hub. */
  credentials(hubId: string, password: string): CloudBrokerCredentials {
    return {
      username: hubId,
      password,
      brokerUrl: this.options.publicBrokerUrl,
      ...(this.options.publicCa ? { ca: this.options.publicCa } : {}),
    };
  }
  /** @brief Remove the unlinked hub’s access to the broker. */
  async revoke(hubId: string): Promise<void> {
    if (!cloudHubId(hubId)) throw new Error('Некорректный идентификатор хаба');
    // Either operation may already have applied when its acknowledgement was lost.
    await this.command({ command: 'deleteClient', username: hubId }, 'Client not found');
    await this.command(
      { command: 'deleteRole', rolename: 'fcplcn-hub-' + hubId },
      'Role not found',
    );
  }
}
