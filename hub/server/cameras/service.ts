/** @file Camera administration and bounded, on-demand JPEG capture on the local hub. */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  MAX_ALARM_CAMERA_JPEG_BYTES,
  MAX_CAMERA_JPEG_BYTES,
  MAX_RTSP_CHANNEL,
  cameraSnapshotOptions,
  type CameraProfile,
  type CameraQuality,
  type CameraSecurityBindings,
  type CameraSnapshot,
  type cameraRoute,
} from '../../shared/cameras.js';
import { identifier } from '../../src/protocol/registry-state.js';
import type { DispatchOptions, DispatchResult } from '../control.js';
import { captureCamera, listCameraChannels, startHlsCapture } from './capture.js';
import { startDemoHlsCapture } from './capture-rtsp.js';
import {
  cameraId,
  cameraRevision,
  cameraSource,
  cameraView,
  CameraError,
  MAX_CAMERAS,
  readCameraConfig,
  type StoredCamera,
} from './config.js';
import { CameraStore, MAX_CAMERA_BINDINGS } from './store.js';
import { CameraStreams } from './streams.js';
import { CameraDiscovery } from './discovery.js';

type CameraRoute = NonNullable<ReturnType<typeof cameraRoute>>;
const MAX_ACTIVE = 4;
const TIMEOUT_MS = 10_000;

export interface CameraBackend {
  listChannels: typeof listCameraChannels;
  capture: typeof captureCamera;
  stream?: typeof startHlsCapture;
}

const demoFixture = new URL('../assets/camera-demo.jpg', import.meta.url);
const demoBackend: CameraBackend = {
  async listChannels() {
    return [
      { id: 'main', name: 'Основной поток' },
      { id: 'sub', name: 'Дополнительный поток' },
    ];
  },
  capture: (_camera, signal) => readFile(demoFixture, { signal }),
  stream: (camera, directory, signal) =>
    startDemoHlsCapture(directory, signal, camera.videoQuality),
};

/** Reject untrusted request fields even when a caller bypasses the same-origin browser API. */
function requireEmpty(body: Record<string, unknown> = {}) {
  if (Object.keys(body).length) throw new CameraError('Запрос не принимает параметры');
}

export class CameraService {
  readonly streams: CameraStreams;
  private readonly discovery: CameraDiscovery;
  private readonly store: CameraStore;
  private readonly backend: CameraBackend;
  private readonly active = new Map<string, { id?: string; abort: AbortController }>();

  constructor(
    directory?: string,
    demo = false,
    backend?: CameraBackend,
    private readonly securityZones: (deviceId: string) => ReadonlySet<string> | undefined = () =>
      undefined,
  ) {
    this.store = new CameraStore(directory);
    this.backend =
      backend ??
      (demo
        ? demoBackend
        : {
            listChannels: listCameraChannels,
            capture: captureCamera,
            stream: startHlsCapture,
          });
    this.streams = new CameraStreams(this.backend.stream);
    this.discovery = new CameraDiscovery(demo);
  }

  close(): void {
    for (const { abort } of this.active.values()) abort.abort();
    this.streams.cancel();
    this.discovery.close();
  }

  securityBindings(deviceId: string): CameraSecurityBindings {
    const zones = this.securityZones(deviceId);
    if (!zones) throw new CameraError('Контроллер не найден', 404);
    return {
      bindings: Object.fromEntries(
        this.store.bindings
          .filter((entry) => entry.deviceId === deviceId && zones.has(entry.zoneId))
          .map(({ zoneId, cameraId }) => [zoneId, cameraId]),
      ),
      cameras: this.store.cameras.map(({ id, name }) => ({ id, name })),
    };
  }

  updateSecurityBinding(deviceId: string, input: Record<string, unknown>): CameraSecurityBindings {
    const { zoneId, cameraId: id } = input;
    if (
      Object.keys(input).length !== 2 ||
      !identifier(zoneId, 32) ||
      (id !== null && !cameraId(id))
    )
      throw new CameraError('Укажите датчик охраны и камеру');
    const zones = this.securityZones(deviceId);
    if (!zones?.has(zoneId)) throw new CameraError('Датчик охраны не найден', 404);
    if (id !== null) this.find(id);
    const current = this.store.bindings;
    const bindings = current.filter(
      (entry) =>
        entry.deviceId !== deviceId || (entry.zoneId !== zoneId && zones.has(entry.zoneId)),
    );
    if (id !== null) {
      if (bindings.length >= MAX_CAMERA_BINDINGS)
        throw new CameraError('Достигнут предел привязок камер к охране', 409);
      bindings.push({ deviceId, zoneId, cameraId: id });
    }
    this.store.save(this.store.cameras, bindings);
    return this.securityBindings(deviceId);
  }

  forgetSecurityDevice(deviceId: string): void {
    const current = this.store.bindings;
    const bindings = current.filter((entry) => entry.deviceId !== deviceId);
    if (current.length !== bindings.length) this.store.save(this.store.cameras, bindings);
  }

  /** Resolve the active sensor binding locally; alarms never carry camera configuration. */
  async captureSecurityAttachment(
    deviceId: string,
    zoneId: string,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    if (!this.securityZones(deviceId)?.has(zoneId)) return;
    const binding = this.store.bindings.find(
      (entry) => entry.deviceId === deviceId && entry.zoneId === zoneId,
    );
    const camera = binding && this.store.cameras.find(({ id }) => id === binding.cameraId);
    if (!camera) return;
    const image = await this.captureFrame(camera, { signal }, 'medium', true);
    if (this.store.bindings.includes(binding) && this.securityZones(deviceId)?.has(zoneId))
      return image;
  }

  async dispatch(
    route: CameraRoute,
    body: Record<string, unknown>,
    options: DispatchOptions,
  ): Promise<DispatchResult> {
    const owner = !options.actor || options.actor.role === 'owner';
    const cameras = this.store.cameras;
    if (route.kind === 'list') {
      requireEmpty(body);
      return { status: 200, data: { cameras: cameras.map((camera) => cameraView(camera, owner)) } };
    }
    if (route.kind === 'snapshot') {
      if (!cameraSnapshotOptions(body))
        throw new CameraError('Некорректные параметры снимка камеры');
      return {
        status: 200,
        data: await this.snapshot(this.find(route.id), body.quality ?? 'high', options),
      };
    }
    if (route.kind === 'stream')
      return { status: 202, data: this.streams.start(this.find(route.id), body, options) };
    if (!owner) throw new CameraError('Настройки камер доступны владельцу дома', 403);
    if (route.kind === 'discover') {
      if (options.actor?.source === 'telegram')
        throw new CameraError('Поиск камер доступен в веб-панели', 403);
      return {
        status: 200,
        data: await this.discovery.scan(body, options, cameras[0]?.host),
      };
    }
    if (route.kind === 'profiles') {
      return { status: 200, data: { profiles: await this.profiles(body, options) } };
    }
    if (route.kind === 'create') {
      if (cameras.length >= MAX_CAMERAS)
        throw new CameraError(`Можно добавить не более ${MAX_CAMERAS} камер`, 409);
      const camera = { ...readCameraConfig(body), id: randomUUID(), revision: 1 };
      this.store.save([...cameras, camera]);
      return { status: 201, data: cameraView(camera, true) };
    }
    const { baseRevision, ...input } = body;
    const current = this.find(route.id, baseRevision, true);
    if (route.kind === 'remove') {
      requireEmpty(input);
      this.store.save(cameras.filter(({ id }) => id !== current.id));
      this.cancel(current.id);
      return { status: 200, data: { ok: true } };
    }
    if (current.revision === Number.MAX_SAFE_INTEGER)
      throw new CameraError('Достигнут предел версий настроек камеры', 409);
    const next = {
      ...readCameraConfig(input, current),
      id: current.id,
      revision: current.revision + 1,
    };
    this.store.save(cameras.map((camera) => (camera.id === current.id ? next : camera)));
    this.cancel(current.id);
    return { status: 200, data: cameraView(next, true) };
  }

  private find(id: string, revision?: unknown, editing = false): StoredCamera {
    const camera = this.store.cameras.find((camera) => camera.id === id);
    if (!camera) throw new CameraError('Камера не найдена', 404);
    if (editing) {
      if (!cameraRevision(revision)) throw new CameraError('Укажите версию настроек камеры');
      if (camera.revision !== revision)
        throw new CameraError('Настройки камеры изменились. Обновите список камер', 409);
    }
    return camera;
  }

  private cancel(cameraId: string): void {
    for (const { id, abort } of this.active.values()) if (id === cameraId) abort.abort();
    this.streams.cancel(cameraId);
  }

  private async profiles(
    body: Record<string, unknown>,
    options: DispatchOptions,
  ): Promise<CameraProfile[]> {
    const { id, baseRevision, ...input } = body;
    if ((id !== undefined && !cameraId(id)) || (id === undefined && baseRevision !== undefined))
      throw new CameraError('Некорректный идентификатор камеры');
    const current = typeof id === 'string' ? this.find(id, baseRevision, true) : undefined;
    const config = readCameraConfig(input, current, true);
    if (config.protocol === 'rtsp')
      return Array.from({ length: MAX_RTSP_CHANNEL }, (_, index) => ({
        id: String(index + 1),
        name: `Канал ${index + 1}`,
      }));
    return this.run(
      config.host,
      options,
      'Не удалось получить каналы ONVIF. Проверьте адрес, порт и учётную запись камеры',
      (signal) => this.backend.listChannels(cameraSource(config), signal),
      current?.id,
    );
  }

  private async snapshot(
    camera: StoredCamera,
    quality: CameraQuality,
    options: DispatchOptions,
  ): Promise<CameraSnapshot> {
    const jpeg = await this.captureFrame(camera, options, quality);
    return { jpeg: jpeg.toString('base64'), capturedAt: new Date().toISOString() };
  }

  private async captureFrame(
    camera: StoredCamera,
    options: DispatchOptions,
    photoQuality: CameraQuality,
    alarm = false,
  ): Promise<Buffer> {
    const source = { ...cameraSource(camera), photoQuality };
    const maxBytes = alarm ? MAX_ALARM_CAMERA_JPEG_BYTES : MAX_CAMERA_JPEG_BYTES;
    if (alarm) source.maxPhotoBytes = maxBytes;
    const jpeg = await this.run(
      camera.host,
      options,
      'Камера не вернула снимок. Проверьте подключение и выбранный канал',
      (signal) => this.backend.capture(source, signal),
      camera.id,
    );
    if (
      !Buffer.isBuffer(jpeg) ||
      jpeg.length < 4 ||
      jpeg.length > maxBytes ||
      jpeg.readUInt16BE(0) !== 0xffd8 ||
      jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9
    )
      throw new CameraError('Камера не вернула подходящий снимок JPEG', 424);
    return jpeg;
  }

  /** One operation per address, with a global cap and no background capture or queues. */
  private async run<T>(
    host: string,
    { signal, remainingMs }: DispatchOptions,
    failure: string,
    operation: (signal: AbortSignal) => Promise<T>,
    id?: string,
  ): Promise<T> {
    if (signal?.aborted) throw new CameraError('Запрос к камере отменён', 408);
    if (this.active.size >= MAX_ACTIVE || this.active.has(host))
      throw new CameraError('Камера занята. Повторите запрос немного позже', 429);
    const abort = new AbortController();
    const deadline = AbortSignal.timeout(
      Math.max(1, Math.min(TIMEOUT_MS, Math.floor(remainingMs ?? TIMEOUT_MS))),
    );
    const requestSignal = AbortSignal.any(
      signal ? [abort.signal, deadline, signal] : [abort.signal, deadline],
    );
    this.active.set(host, { id, abort });
    try {
      const value = await operation(requestSignal);
      requestSignal.throwIfAborted();
      return value;
    } catch {
      if (abort.signal.aborted) throw new CameraError('Запрос к камере отменён', 408);
      if (signal?.aborted || deadline.aborted)
        throw new CameraError('Камера не успела ответить на запрос', 408);
      throw new CameraError(failure, 424);
    } finally {
      this.active.delete(host);
    }
  }
}
