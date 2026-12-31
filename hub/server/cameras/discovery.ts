/**
 * @file discovery.ts
 * @brief Explicit, read-only ONVIF camera discovery on a single private IPv4 subnet.
 */
import { performance } from 'node:perf_hooks';
import type { CameraDiscoveryCandidate, CameraDiscoveryResult } from '../../shared/cameras.js';
import type { DispatchOptions } from '../control.js';
import { localIpv4 } from '../plc-web.js';
import { probeOnvifCamera } from './capture.js';
import { CameraError } from './config.js';

const DEFAULT_ADDRESS = '192.168.10.1';
const DEFAULT_PORT = 80;
const CACHE_MS = 8_000;
const PROBE_MS = 550;
const DISCOVERY_MS = 8_200;
const WORKERS = 32;

/** @brief Identify the local subnet prefix for camera discovery. */
const prefix = (address: string) => address.slice(0, address.lastIndexOf('.') + 1);
const noAddress: CameraDiscoveryResult = { address: null, subnet: null, cameras: [] };

/** @brief Coordinate bounded camera discovery on the hub network. */
export class CameraDiscovery {
  private pending?: AbortController;
  private last?: {
    subnet: string;
    port: number;
    finishedAt: number;
    cameras: CameraDiscoveryCandidate[];
  };

  /** @brief Choose simulated discovery or supply the ONVIF probe for local cameras. */
  constructor(
    private readonly demo: boolean,
    private readonly probe = probeOnvifCamera,
  ) {}

  /** @brief Cancel outstanding discovery probes. */
  close(): void {
    this.pending?.abort();
  }

  /** @brief Search the hub network for supported camera endpoints. */
  async scan(
    body: Record<string, unknown>,
    options: DispatchOptions,
    knownCameraHost?: string,
  ): Promise<CameraDiscoveryResult> {
    if (Object.keys(body).some((key) => key !== 'address' && key !== 'onvifPort'))
      throw new CameraError('Укажите локальный IPv4-адрес хаба и порт ONVIF');
    const port = body.onvifPort === undefined ? DEFAULT_PORT : body.onvifPort;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new CameraError('Введите порт ONVIF от 1 до 65535');
    const fromHost = localIpv4(options.localHost?.split(':')[0]);
    const requested = localIpv4(body.address);
    if (body.address !== undefined && !requested)
      throw new CameraError('Для поиска введите локальный IPv4-адрес хаба');
    if (requested && fromHost && requested !== fromHost)
      throw new CameraError('Используйте IPv4-адрес, по которому открыта веб-панель хаба');
    const address =
      requested ?? fromHost ?? localIpv4(knownCameraHost) ?? (this.demo ? DEFAULT_ADDRESS : null);
    if (!address) return noAddress;
    const base = prefix(address);
    const subnet = base + '0/24';
    const view = (cameras: CameraDiscoveryCandidate[]) => ({ address, subnet, cameras });
    if (this.demo)
      return view(
        [
          { host: base + '70', onvifPort: port, name: 'Камера у ворот' },
          { host: base + '71', onvifPort: port, name: 'Камера во дворе' },
        ].filter(({ host }) => host !== address),
      );
    if (this.pending) throw new CameraError('Поиск камер уже выполняется', 409);
    if (this.last && performance.now() - this.last.finishedAt < CACHE_MS) {
      if (this.last.subnet === subnet && this.last.port === port) return view(this.last.cameras);
      throw new CameraError(
        'Подождите несколько секунд перед поиском с новым адресом или портом',
        429,
      );
    }

    const abort = new AbortController();
    const timeout = AbortSignal.timeout(
      Math.max(50, Math.min(DISCOVERY_MS, Math.floor(options.remainingMs ?? DISCOVERY_MS) - 150)),
    );
    const signal = AbortSignal.any(
      options.signal ? [options.signal, abort.signal, timeout] : [abort.signal, timeout],
    );
    this.pending = abort;
    try {
      const cameras = await this.inspectSubnet(base, address, port, signal);
      if (options.signal?.aborted || abort.signal.aborted)
        throw new CameraError('Поиск камер отменён', 408);
      this.last = { subnet, port, finishedAt: performance.now(), cameras };
      return view(cameras);
    } finally {
      this.pending = undefined;
    }
  }

  /** @brief Probe candidate addresses within a selected subnet. */
  private async inspectSubnet(
    base: string,
    address: string,
    port: number,
    signal: AbortSignal,
  ): Promise<CameraDiscoveryCandidate[]> {
    const devices: CameraDiscoveryCandidate[] = [];
    let tail = 1;
    await Promise.all(
      Array.from({ length: WORKERS }, async () => {
        while (tail < 255 && !signal.aborted) {
          const host = base + tail++;
          if (host === address) continue;
          const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)]);
          if (await this.probe(host, port, probeSignal).catch(() => false))
            devices.push({ host, onvifPort: port, name: 'Камера ' + host });
        }
      }),
    );
    return devices.sort(
      (a, b) => Number(a.host.slice(base.length)) - Number(b.host.slice(base.length)),
    );
  }
}
