/**
 * @file plc-discovery.ts
 * @brief Discover, enroll and detach FCPLCn controllers on the hub LAN.
 */
import type { HubEngine } from '../src/engine-types.js';
import type { DiscoveredPlc, PlcNetwork, PlcScanResult } from '../shared/plc-discovery.js';
import type { Product } from '../shared/types.js';
import type { HubControl } from './control.js';
import { PlcMqttError, type PlcMqttAccounts } from './plc-mqtt.js';
import { jsonRecord, localIpv4, plcRequest } from './plc-web.js';

interface PlcProbe extends DiscoveredPlc {
  configured: boolean;
}

const demoAddress = '192.0.2.1';
const demoPlc = { deviceId: 'fcplcn-demo-entry', name: 'Прихожая', ip: '192.0.2.40' };
/** @brief Identify the subnet prefix used for local PLC discovery. */
const subnetPrefix = (address: string) => address.slice(0, address.lastIndexOf('.') + 1);
/** @brief Describe the hub’s active discovery network. */
const network = (address: string | null): PlcNetwork => ({
  address,
  subnet: address ? subnetPrefix(address) + '0/24' : null,
});
const cacheMs = 8000;
const expiryMs = 90000;

/** @brief Report a discovery or pairing failure for the operator. */
export class PlcDiscoveryError extends Error {
  /** @brief Associate a PLC discovery or enrollment failure with its HTTP status. */
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** @brief Coordinate LAN discovery, commissioning and removal of PLCs. */
export class PlcDiscovery {
  private mqttPort = 1883;
  private accounts?: PlcMqttAccounts;
  private lanAddress?: () => Promise<string | null>;
  private clearDeviceHistory?: (deviceId: string) => Promise<void>;
  private pending?: { address: string; result: Promise<DiscoveredPlc[]> };
  private last?: { address: string; completedAt: number; devices: DiscoveredPlc[] };
  private changing = new Set<string>();
  private confirmedAdds = new Map<string, number>();
  private retryingCleanup = false;
  private lastCleanupAttempt?: string;

  /** @brief Bind PLC enrollment to the hub engine and device cleanup callbacks. */
  constructor(
    private readonly options: {
      engine: HubEngine;
      product: Product;
      demo: boolean;
      control: HubControl;
      clearAutomation(deviceId: string): void;
    },
  ) {}

  /** @brief Apply selected connection settings to a reachable PLC. */
  configure(settings: {
    accounts?: PlcMqttAccounts;
    mqttPort: number;
    lanAddress: () => Promise<string | null>;
    clearDeviceHistory?: (deviceId: string) => Promise<void>;
  }) {
    this.accounts = settings.accounts;
    this.mqttPort = settings.mqttPort;
    this.lanAddress = settings.lanAddress;
    this.clearDeviceHistory = settings.clearDeviceHistory;
  }

  /** @brief Describe the LAN available for discovery. */
  async network(): Promise<PlcNetwork> {
    return network(this.options.demo ? demoAddress : localIpv4(await this.lanAddress?.()));
  }

  /** @brief Search for compatible PLCs on the selected network. */
  async scan(input: Record<string, unknown>, host: string | undefined): Promise<PlcScanResult> {
    if (Object.keys(input).some((key) => key !== 'address'))
      throw new PlcDiscoveryError(400, 'Укажите локальный IPv4-адрес хаба.');
    if (this.options.demo) return this.scanView(demoAddress, this.demoCandidates());
    const fromHost = localIpv4(host?.split(':')[0]);
    const address = input.address === undefined ? fromHost : localIpv4(input.address);
    if (input.address !== undefined && !address)
      throw new PlcDiscoveryError(400, 'Укажите локальный IPv4-адрес хаба.');
    if (address && fromHost && address !== fromHost)
      throw new PlcDiscoveryError(400, 'Используйте IPv4-адрес, по которому открыта панель хаба.');
    if (!address) return { address: null, subnet: null, devices: [] };
    if (this.pending) {
      if (this.pending.address !== address)
        throw new PlcDiscoveryError(
          409,
          'Выполняется поиск PLC. Повторите через несколько секунд.',
        );
      return this.scanView(address, await this.pending.result);
    }
    if (this.last && Date.now() - this.last.completedAt < cacheMs) {
      if (this.last.address !== address)
        throw new PlcDiscoveryError(
          429,
          'Подождите несколько секунд перед поиском в другой подсети.',
        );
      return this.scanView(address, this.last.devices);
    }

    const pending = { address, result: this.inspectSubnet(address) };
    this.pending = pending;
    try {
      const devices = await pending.result;
      this.last = { address, devices, completedAt: Date.now() };
      return this.scanView(address, devices);
    } finally {
      this.pending = undefined;
    }
  }

  /** @brief Forget a PLC and retire its broker access. */
  async unlink(deviceId: string, input: Record<string, unknown>) {
    if (!this.validDeviceId(deviceId) || Object.keys(input).length)
      throw new PlcDiscoveryError(400, 'Укажите PLC для удаления.');
    const { engine, demo, control } = this.options;
    if (!engine.forgetDevice) throw new PlcDiscoveryError(503, 'Удаление PLC недоступно.');
    const device = engine.snapshot().devices.find((entry) => entry.id === deviceId);
    if (!device && !engine.isDeviceForgotten?.(deviceId))
      throw new PlcDiscoveryError(404, 'PLC не найден.');
    if (this.changing.has(deviceId))
      throw new PlcDiscoveryError(409, 'Хаб уже обновляет привязку этого PLC.');

    if (control.houseSecurity?.hasPendingControl)
      throw new PlcDiscoveryError(409, 'Дождитесь завершения текущего действия охраны.');
    const release = control.holdMaintenance();
    this.changing.add(deviceId);
    try {
      if (!demo && device?.online && engine.snapshot().broker.connected)
        await this.detachOnline(deviceId);
      await engine.forgetDevice(deviceId);
      this.confirmedAdds.delete(deviceId);
      this.last = undefined;
      try {
        await this.finishCleanup(deviceId);
        return { ok: true };
      } catch {
        return { ok: true, cleanupPending: true };
      }
    } finally {
      this.changing.delete(deviceId);
      release();
    }
  }

  /** @brief Detach a reachable PLC before removing the local association. */
  private async detachOnline(deviceId: string): Promise<void> {
    const { control, product } = this.options;
    const result = await control.service(deviceId, 'GET', '/status', undefined, {
      maintenance: true,
    });
    const status = jsonRecord(result.data);
    const revision = status?.revision;
    const linux = jsonRecord(status?.linux);
    if (
      result.status !== 200 ||
      jsonRecord(status?.product)?.name !== product.name ||
      jsonRecord(status?.device)?.id !== deviceId ||
      !this.validRevision(revision) ||
      !linux ||
      typeof linux.host !== 'string'
    )
      throw new PlcDiscoveryError(502, 'Не удалось прочитать настройки PLC перед удалением.');
    if (linux.host === '') return;
    if (jsonRecord(status?.hardware)?.rebootRequired === true)
      throw new PlcDiscoveryError(
        409,
        'Перезагрузите PLC для применения настроек платы и повторите удаление.',
      );

    const applied = await control.service(
      deviceId,
      'POST',
      '/config',
      { baseRevision: revision, linux: { host: '', username: '', password: '' } },
      { maintenance: true },
    );
    const data = jsonRecord(applied.data);
    if (applied.status === 200 && data?.ok === true) return;
    if (data?.unknown === true) {
      const wifi = jsonRecord(jsonRecord(status?.wifi)?.sta);
      const ethernet = jsonRecord(status?.ethernet);
      for (const ip of new Set([localIpv4(ethernet?.ip), localIpv4(wifi?.ip)])) {
        if (!ip) continue;
        const candidate = await this.probe(ip);
        if (candidate?.deviceId === deviceId && !candidate.configured) return;
      }
      throw new PlcDiscoveryError(504, 'PLC не подтвердил отвязку MQTT. Повторите удаление.');
    }
    throw new PlcDiscoveryError(
      409,
      'PLC отклонил отвязку MQTT. Проверьте настройки и повторите удаление.',
    );
  }

  /** @brief Retry retained-topic cleanup left by prior removals. */
  async retryCleanups(): Promise<void> {
    const { engine, control } = this.options;
    if (this.retryingCleanup || !engine.snapshot().broker.connected) return;
    const candidates = engine.pendingDeviceCleanups?.().filter((id) => !this.changing.has(id));
    if (!candidates?.length || control.houseSecurity?.hasPendingControl) return;
    const lastIndex = this.lastCleanupAttempt ? candidates.indexOf(this.lastCleanupAttempt) : -1;
    const deviceId = candidates[(lastIndex + 1) % candidates.length];

    this.retryingCleanup = true;
    let release: (() => void) | undefined;
    try {
      release = control.holdMaintenance();
      this.lastCleanupAttempt = deviceId;
      this.changing.add(deviceId);
      await this.finishCleanup(deviceId);
    } catch {
      // The persisted entry is retried when the broker and database are available.
    } finally {
      this.changing.delete(deviceId);
      this.retryingCleanup = false;
      release?.();
    }
  }

  /** @brief Complete cleanup for one unlinked PLC. */
  private async finishCleanup(deviceId: string): Promise<void> {
    const { engine, clearAutomation, demo } = this.options;
    try {
      clearAutomation(deviceId);
      await this.clearDeviceHistory?.(deviceId);
      await this.accounts?.revokeIndividual(deviceId);
      if (!demo) {
        if (!engine.clearRetainedDevice) throw new Error('Очистка MQTT недоступна');
        await engine.clearRetainedDevice(deviceId);
      }
      engine.completeDeviceCleanup?.(deviceId);
    } catch {
      throw new PlcDiscoveryError(
        503,
        'Хаб ещё не очистил данные этого PLC. Повторите добавление, когда MQTT и база снова будут доступны.',
      );
    }
  }

  /** @brief List virtual devices available in demonstration mode. */
  private demoCandidates(): DiscoveredPlc[] {
    return this.options.engine.discoverDemoDevices?.() ?? [demoPlc];
  }

  /** @brief Commission a selected PLC with this hub. */
  async add(input: Record<string, unknown>, host: string | undefined, signal?: AbortSignal) {
    const { deviceId, ip } = input;
    const { username = 'admin', password = '' } = input;
    if (
      Object.keys(input).some((key) => !['deviceId', 'ip', 'username', 'password'].includes(key)) ||
      (input.username === undefined) !== (input.password === undefined) ||
      !this.validDeviceId(deviceId) ||
      typeof ip !== 'string' ||
      typeof username !== 'string' ||
      !username.trim() ||
      Buffer.byteLength(username) > 64 ||
      typeof password !== 'string' ||
      Buffer.byteLength(password) > 128 ||
      /[\x00-\x1f\x7f]/.test(username + password)
    )
      throw new PlcDiscoveryError(400, 'Укажите выбранный PLC и данные входа в его веб-панель.');
    const { engine, demo } = this.options;
    const { accounts, mqttPort } = this;
    const checkActive = () => {
      if (signal?.aborted) throw new PlcDiscoveryError(408, 'Срок подключения ПЛК истёк.');
    };
    checkActive();
    if (
      engine.snapshot().devices.some((device) => device.id === deviceId) ||
      (this.confirmedAdds.get(deviceId) ?? 0) > Date.now()
    )
      return { deviceId };

    if (demo) {
      if (
        !this.demoCandidates().some(
          (candidate) => candidate.deviceId === deviceId && candidate.ip === ip,
        )
      )
        throw new PlcDiscoveryError(404, 'Виртуальный PLC не найден.');
      if (username !== 'admin' || password !== '')
        throw new PlcDiscoveryError(
          403,
          'Для нового виртуального PLC используйте admin с пустым паролем.',
        );
      if (!engine.enrollDemoDevice)
        throw new PlcDiscoveryError(503, 'Добавление виртуального PLC недоступно.');
      if (this.changing.has(deviceId))
        throw new PlcDiscoveryError(409, 'Хаб уже обновляет привязку этого PLC.');
      const forgotten = engine.isDeviceForgotten?.(deviceId) === true;
      const release = forgotten ? this.options.control.holdMaintenance() : undefined;
      this.changing.add(deviceId);
      try {
        if (forgotten) await this.finishCleanup(deviceId);
        checkActive();
        return { deviceId: engine.enrollDemoDevice(deviceId) };
      } finally {
        this.changing.delete(deviceId);
        release?.();
      }
    }

    const recent = this.last;
    const panelAddress = localIpv4(host?.split(':')[0]);
    if (
      !localIpv4(ip) ||
      !recent ||
      Date.now() - recent.completedAt > expiryMs ||
      (panelAddress && recent.address !== panelAddress) ||
      !recent.devices.some((device) => device.ip === ip && device.deviceId === deviceId)
    )
      throw new PlcDiscoveryError(409, 'Обновите результаты поиска и снова выберите PLC.');
    if (!accounts || !engine.snapshot().broker.connected)
      throw new PlcDiscoveryError(
        503,
        'Для добавления PLC требуется работающий локальный Mosquitto хаба.',
      );
    if (this.changing.has(deviceId))
      throw new PlcDiscoveryError(409, 'Хаб уже обновляет привязку этого PLC.');
    const forgotten = engine.isDeviceForgotten?.(deviceId) === true;
    const release = forgotten ? this.options.control.holdMaintenance() : undefined;
    this.changing.add(deviceId);
    let cookie: string | undefined;
    try {
      const discovered = await this.probe(ip);
      if (discovered?.deviceId !== deviceId || (discovered.configured && !forgotten))
        throw new PlcDiscoveryError(409, 'PLC сменил адрес или уже настроен. Обновите поиск.');
      checkActive();
      const login = await plcRequest(ip, '/login', { body: { username, password } });
      cookie = login.cookie;
      if (login.status === 403 || login.status === 401)
        throw new PlcDiscoveryError(403, 'PLC отклонил логин или пароль веб-панели.');
      if (login.status === 429)
        throw new PlcDiscoveryError(429, 'PLC временно ограничил попытки входа.');
      if (login.status !== 200 || login.data?.ok !== true || !cookie)
        throw new PlcDiscoveryError(502, 'Не удалось войти в сервисную панель PLC.');

      const status = await plcRequest(ip, '/status', { cookie });
      if (
        status.status !== 200 ||
        jsonRecord(status.data?.product)?.name !== this.options.product.name ||
        jsonRecord(status.data?.device)?.id !== deviceId
      )
        throw new PlcDiscoveryError(409, 'Личность PLC изменилась. Обновите поиск.');
      const config = await plcRequest(ip, '/config', { cookie });
      const revision = config.data?.revision;
      if (config.status !== 200 || !this.validRevision(revision))
        throw new PlcDiscoveryError(502, 'Не удалось прочитать сохранённые настройки PLC.');
      const linux = jsonRecord(config.data?.linux);
      const panelHost = host?.split(':')[0].toLowerCase();
      const configuredHost = typeof linux?.host === 'string' ? linux.host.toLowerCase() : undefined;
      if (
        configuredHost !== '' &&
        !(
          forgotten &&
          configuredHost &&
          linux?.port === mqttPort &&
          (configuredHost === recent.address || configuredHost === panelHost)
        )
      )
        throw new PlcDiscoveryError(409, 'У PLC уже сохранена привязка к другому MQTT.');
      if (engine.snapshot().devices.some((device) => device.id === deviceId)) return { deviceId };
      // Even a purged offline PLC could have reconnected with shared credentials
      // while it was still excluded. Remove any new retained frames before enrolment.
      checkActive();
      if (forgotten) await this.finishCleanup(deviceId);

      const replace = (await accounts.snapshot()).accounts.includes(deviceId);
      checkActive();
      let saved = false;
      await accounts.issue({ deviceId, replace }, async (credentials) => {
        checkActive();
        const applied = await plcRequest(ip, '/config', {
          cookie,
          body: {
            baseRevision: revision,
            linux: {
              host: recent.address,
              port: mqttPort,
              username: credentials.username,
              password: credentials.password,
            },
          },
        }).catch(() => null);
        // The controller may reconnect before delivering the reply. Keep the account in that
        // case and let the hub wait for actual MQTT telemetry instead of undoing a possible save.
        if (applied && (applied.status !== 200 || (applied.data && applied.data.ok !== true)))
          throw new PlcDiscoveryError(
            409,
            'PLC отклонил сохранение. Проверьте его настройки и повторите поиск.',
          );
        saved = applied?.data?.ok === true;
      });
      engine.permitDevice?.(deviceId);
      // A search that started before this save may still return the old discovery response.
      if (saved) this.confirmedAdds.set(deviceId, Date.now() + expiryMs);
      return { deviceId };
    } catch (error) {
      if (error instanceof PlcDiscoveryError || error instanceof PlcMqttError) throw error;
      throw new PlcDiscoveryError(502, 'PLC перестал отвечать по локальной сети. Обновите поиск.');
    } finally {
      this.changing.delete(deviceId);
      release?.();
      if (cookie) void plcRequest(ip, '/logout', { cookie, body: {} }).catch(() => {});
    }
  }

  /** @brief Project a discovery result without private device credentials. */
  private scanView(address: string, devices: DiscoveredPlc[]): PlcScanResult {
    const seen = new Set(this.options.engine.snapshot().devices.map((device) => device.id));
    const now = Date.now();
    for (const [id, until] of this.confirmedAdds) {
      if (until <= now) this.confirmedAdds.delete(id);
      else seen.add(id);
    }
    return {
      ...network(address),
      devices: devices.filter((plc) => !seen.has(plc.deviceId)),
    };
  }

  /** @brief Check a candidate PLC identifier. */
  private validDeviceId(id: unknown): id is string {
    return (
      typeof id === 'string' &&
      /^[A-Za-z0-9_-]{1,64}$/.test(id) &&
      id.startsWith(this.options.product.id + '-') &&
      id.length > this.options.product.id.length + 1
    );
  }

  /** @brief Validate a reported configuration revision. */
  private validRevision(value: unknown): value is number {
    return (
      typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xffffffff
    );
  }

  /** @brief Check one LAN address for a compatible PLC response. */
  private async probe(ip: string): Promise<PlcProbe | null> {
    try {
      const response = await plcRequest(ip, '/discovery');
      const data = response.data;
      if (
        response.status !== 200 ||
        data?.product !== this.options.product.name ||
        data.protocol !== 1 ||
        typeof data.configured !== 'boolean' ||
        !this.validDeviceId(data.deviceId) ||
        typeof data.name !== 'string' ||
        Buffer.byteLength(data.name) > 128
      )
        return null;
      const { boardId, boardName } = data;
      return {
        ip,
        deviceId: data.deviceId,
        name: data.name.trim() || data.deviceId,
        configured: data.configured,
        ...(typeof boardId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(boardId) && { boardId }),
        ...(typeof boardName === 'string' &&
          Buffer.byteLength(boardName) <= 128 &&
          !/[\p{Cc}\p{Cf}]/u.test(boardName) &&
          boardName.trim() && { boardName: boardName.trim() }),
      };
    } catch {
      return null;
    }
  }

  /** @brief Inspect eligible hosts within a discovery subnet. */
  private async inspectSubnet(address: string): Promise<DiscoveredPlc[]> {
    const prefix = subnetPrefix(address);
    const hosts = Array.from({ length: 254 }, (_, index) => prefix + (index + 1)).filter(
      (ip) => ip !== address,
    );
    const found: DiscoveredPlc[] = [];
    let index = 0;
    await Promise.all(
      Array.from({ length: 24 }, async () => {
        while (index < hosts.length) {
          const candidate = await this.probe(hosts[index++]);
          if (
            candidate &&
            (!candidate.configured || this.options.engine.isDeviceForgotten?.(candidate.deviceId))
          ) {
            const { configured, ...device } = candidate;
            found.push(device);
          }
        }
      }),
    );
    found.sort(
      (left, right) => Number(left.ip.slice(prefix.length)) - Number(right.ip.slice(prefix.length)),
    );
    const known = new Set<string>();
    return found.filter((device) => {
      if (known.has(device.deviceId)) return false;
      known.add(device.deviceId);
      return true;
    });
  }
}
