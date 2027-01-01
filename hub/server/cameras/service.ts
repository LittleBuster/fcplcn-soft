/**
 * @file service.ts
 * @brief Camera administration and bounded, on-demand JPEG capture on the local hub.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_CAMERA_ARCHIVE_FOLDER,
  DEFAULT_CAMERA_RETENTION_DAYS,
  MAX_ALARM_CAMERA_JPEG_BYTES,
  MAX_CAMERA_JPEG_BYTES,
  MAX_RTSP_CHANNEL,
  cameraArchiveDownloadGrant,
  cameraArchiveFolder,
  cameraArchiveOptions,
  cameraPlaybackOptions,
  cameraSnapshotOptions,
  cameraStreamGrant,
  type CameraPlaybackProfiles,
  type CameraProfile,
  type CameraProfileDiscovery,
  type CameraSecurityBindings,
  type CameraSecurityDeviceBindings,
  type CameraSnapshot,
  type CameraSnapshotOptions,
  type CameraView,
  type cameraRoute,
} from '../../shared/cameras.js';
import { rows } from '../../shared/controller-items.js';
import type { DeviceView } from '../../shared/types.js';
import { identifier } from '../../src/protocol/registry-state.js';
import type { DispatchOptions, DispatchResult } from '../control.js';
import { captureCamera, listCameraChannels, startHlsCapture } from './capture.js';
import { startDemoHlsCapture } from './capture-rtsp.js';
import {
  cameraHasSelectableChannel,
  cameraId,
  cameraRevision,
  cameraSource,
  cameraView,
  CameraError,
  MAX_CAMERAS,
  readCameraConfig,
  readCameraProfiles,
  sameCameraConnection,
  type CameraConfig,
  type StoredCamera,
} from './config.js';
import { CameraStore, MAX_CAMERA_BINDINGS, type StoredCameraBinding } from './store.js';
import { CameraStreams } from './streams.js';
import { CameraDiscovery } from './discovery.js';
import { CameraRecorder } from './recorder.js';
import { CameraMonitorStore } from './monitor.js';

type CameraRoute = NonNullable<ReturnType<typeof cameraRoute>>;
const MAX_ACTIVE = 4;
const TIMEOUT_MS = 10_000;
const ARCHIVE_CLEANUP_RETRY_MS = 60_000;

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
  stream: (_camera, directory, signal) => startDemoHlsCapture(directory, signal),
};

/** Reject untrusted request fields even when a caller bypasses the same-origin browser API. */
function requireEmpty(body: Record<string, unknown> = {}) {
  if (Object.keys(body).length) throw new CameraError('Запрос не принимает параметры');
}

/** @brief Enumerate usable RTSP profiles for the camera. */
function rtspProfiles(): CameraProfile[] {
  return Array.from({ length: MAX_RTSP_CHANNEL }, (_, index) => ({
    id: String(index + 1),
    name: `Канал ${index + 1}`,
  }));
}

/** @brief Identify security zones available for a camera binding. */
function securityZoneIds(device: DeviceView): Set<string> {
  return new Set(
    rows(device.controllers.security?.data.items).flatMap(({ id }) =>
      typeof id === 'string' ? [id] : [],
    ),
  );
}

/** @brief Manage camera settings, snapshots, streams and alarm bindings. */
export class CameraService {
  readonly streams: CameraStreams;
  private readonly discovery: CameraDiscovery;
  private readonly store: CameraStore;
  private readonly monitor: CameraMonitorStore;
  private readonly backend: CameraBackend;
  private readonly recorder: CameraRecorder;
  private readonly recordingsPaused: boolean;
  private readonly active = new Map<string, { id?: string; abort: AbortController }>();
  private readonly removals = new Map<string, Promise<boolean>>();
  private cleanupTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  /** @brief Select the camera backend and attach monitor settings and recording storage. */
  constructor(
    directory?: string,
    demo = false,
    backend?: CameraBackend,
    private readonly devices: () => readonly DeviceView[] = () => [],
    recordingsDir: string | null | undefined = directory && join(directory, 'recordings'),
    recordingsRequireMarker = false,
  ) {
    this.store = new CameraStore(directory);
    this.monitor = new CameraMonitorStore(directory);
    this.backend =
      backend ??
      (demo
        ? demoBackend
        : {
            listChannels: listCameraChannels,
            capture: captureCamera,
            stream: startHlsCapture,
          });
    this.recordingsPaused = recordingsDir === null;
    this.recorder = new CameraRecorder(recordingsDir ?? undefined, demo, recordingsRequireMarker);
    const live = this.backend.stream;
    this.streams = new CameraStreams(
      live && ((...args) => this.recorder.stream(...args, live)),
      directory,
    );
    this.discovery = new CameraDiscovery(demo);
    try {
      this.recorder.reconcile(this.store.cameras);
      if (!this.recordingsPaused) this.retryArchiveCleanup();
    } catch (error) {
      // Other hub functions must start even if the private camera database cannot be read.
      if (!(error instanceof CameraError)) throw error;
    }
  }

  /** @brief Stop camera sessions, recording and discovery. */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.cleanupTimer);
    for (const { abort } of this.active.values()) abort.abort();
    this.discovery.close();
    await Promise.all(this.removals.values());
    await Promise.all([this.streams.close(), this.recorder.close()]);
  }

  /** @brief Resolve an authorized archive range for download. */
  openArchiveDownload(id: string, at: number) {
    return this.recorder.openDownload(this.find(id), at);
  }

  /** @brief Read saved security camera bindings. */
  securityBindings(deviceId: string, includeCatalog: boolean): CameraSecurityBindings {
    const zones = this.securityZones(deviceId);
    if (!zones) throw new CameraError('Контроллер не найден', 404);
    const bindings = this.store.bindings.filter(
      ({ deviceId: device, zoneId }) => device === deviceId && zones.has(zoneId),
    );
    return this.securityBindingsView(bindings, includeCatalog);
  }

  /** @brief Select bindings for the supplied set of PLCs. */
  securityBindingsForDevices(): CameraSecurityDeviceBindings {
    const stored = this.store.bindings;
    if (!stored.length) return { devices: {} };
    const grouped = new Map<string, StoredCameraBinding[]>();
    for (const binding of stored) {
      const entries = grouped.get(binding.deviceId) ?? [];
      entries.push(binding);
      grouped.set(binding.deviceId, entries);
    }
    const devices: CameraSecurityDeviceBindings['devices'] = {};
    for (const device of this.devices()) {
      const bindings = grouped.get(device.id);
      if (!bindings) continue;
      const zones = securityZoneIds(device);
      const active = bindings.filter(({ zoneId }) => zones.has(zoneId));
      if (active.length) devices[device.id] = this.securityBindingsView(active, false);
    }
    return { devices };
  }

  /** @brief List the security zones eligible for camera assignment. */
  private securityZones(deviceId: string): Set<string> | undefined {
    const device = this.devices().find(({ id }) => id === deviceId);
    return device && securityZoneIds(device);
  }

  /** @brief Prepare the binding editor’s public view. */
  private securityBindingsView(
    bindings: readonly StoredCameraBinding[],
    includeCatalog: boolean,
  ): CameraSecurityBindings {
    const assigned = new Set(bindings.map(({ cameraId }) => cameraId));
    return {
      bindings: Object.fromEntries(bindings.map(({ zoneId, cameraId }) => [zoneId, cameraId])),
      cameras: this.store.cameras
        .filter(({ id }) => includeCatalog || assigned.has(id))
        .map(({ id, name }) => ({ id, name })),
    };
  }

  /** @brief Persist a camera selection for one security zone. */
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
    return this.securityBindings(deviceId, true);
  }

  /** @brief Remove bindings for an unlinked PLC. */
  forgetSecurityDevice(deviceId: string): void {
    const current = this.store.bindings;
    const bindings = current.filter((entry) => entry.deviceId !== deviceId);
    if (current.length !== bindings.length) this.store.save(this.store.cameras, bindings);
  }

  /** @brief Find the camera associated with a given sensor. */
  private securityBinding(deviceId: string, zoneId: string) {
    if (!this.securityZones(deviceId)?.has(zoneId)) return;
    return this.store.bindings.find(
      (entry) => entry.deviceId === deviceId && entry.zoneId === zoneId,
    );
  }

  /** @brief Resolve the configured security camera ID. */
  securityCameraId(deviceId: string, zoneId: string) {
    return this.securityBinding(deviceId, zoneId)?.cameraId;
  }

  /** Resolve the active sensor binding locally; alarms never carry camera configuration. */
  async captureSecurityAttachment(
    deviceId: string,
    zoneId: string,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    const binding = this.securityBinding(deviceId, zoneId);
    const camera = binding && this.store.cameras.find(({ id }) => id === binding.cameraId);
    if (!camera) return;
    const image = await this.captureFrame(camera, { signal }, { quality: 'medium', alarm: true });
    if (this.store.bindings.includes(binding) && this.securityZones(deviceId)?.has(zoneId))
      return image;
  }

  /** @brief Dispatch a camera management or playback operation. */
  async dispatch(
    route: CameraRoute,
    body: Record<string, unknown>,
    options: DispatchOptions,
  ): Promise<DispatchResult> {
    if (this.closed) throw new CameraError('Сервис камер останавливается', 503);
    const owner = !options.actor || options.actor.role === 'owner';
    const cameras = this.store.cameras;
    if (route.kind === 'monitor' || route.kind === 'monitor-update') {
      if (route.kind === 'monitor') requireEmpty(body);
      return {
        status: 200,
        data: this.monitor.settings(
          options.actor,
          cameras,
          route.kind === 'monitor' ? undefined : body,
        ),
      };
    }
    if (route.kind === 'list') {
      requireEmpty(body);
      return { status: 200, data: { cameras: cameras.map((camera) => this.view(camera, owner)) } };
    }
    if (route.kind === 'playback-profiles') {
      requireEmpty(body);
      const camera = this.find(route.id);
      const { channel } = camera;
      const profiles =
        camera.protocol === 'onvif'
          ? (camera.profiles ?? (await this.discoverProfiles(camera, options, camera)).profiles)
          : cameraHasSelectableChannel(camera)
            ? rtspProfiles()
            : [{ id: channel, name: `Канал ${channel}` }];
      const data: CameraPlaybackProfiles = {
        channel,
        profiles: profiles.some(({ id }) => id === channel)
          ? profiles
          : [{ id: channel, name: 'Профиль из настроек' }, ...profiles],
      };
      return { status: 200, data };
    }
    if (route.kind === 'archive') {
      if (!cameraArchiveOptions(body))
        throw new CameraError('Укажите период записей в пределах одного дня');
      return {
        status: 200,
        data: await this.recorder.archive(this.find(route.id), body.from, body.to),
      };
    }
    if (route.kind === 'archive-download') {
      if (!options.actor || options.actor.source === 'telegram')
        throw new CameraError('Загрузка архива доступна в веб-панели', 403);
      if (!cameraArchiveDownloadGrant(body))
        throw new CameraError('Укажите фрагмент записи для загрузки');
      if (!options.cameraArchiveDownloadUpload)
        throw new CameraError('Облачная передача записи недоступна', 503);
      await this.recorder.startDownload(
        this.find(route.id),
        body,
        options.cameraArchiveDownloadUpload,
        options.signal,
      );
      return { status: 202, data: { id: body.id } };
    }
    if (route.kind === 'snapshot') {
      if (!cameraSnapshotOptions(body))
        throw new CameraError('Некорректные параметры снимка камеры');
      return {
        status: 200,
        data: await this.snapshot(this.find(route.id), options, body),
      };
    }
    if (route.kind === 'stream') {
      const camera = this.find(route.id);
      if (body.archiveAt !== undefined) {
        const valid = options.actor ? cameraStreamGrant(body) : cameraPlaybackOptions(body);
        if (!valid || typeof body.archiveAt !== 'number')
          throw new CameraError('Укажите время записи для просмотра');
        const playback = await this.recorder.preparePlayback(
          camera,
          body.archiveAt,
          options.signal,
        );
        if (options.signal?.aborted) throw new CameraError('Запрос к архиву отменён', 408);
        this.find(route.id, camera.revision, true);
        return { status: 202, data: this.streams.start(camera, body, options, playback) };
      }
      return { status: 202, data: this.streams.start(camera, body, options) };
    }
    if (!owner) throw new CameraError('Настройки камер доступны владельцу дома', 403);
    if (route.kind === 'archive-folders') {
      requireEmpty(body);
      const storage = this.recorder.archiveStorage;
      const folders = await storage.folders();
      return {
        status: 200,
        data: {
          folders: [...new Set([DEFAULT_CAMERA_ARCHIVE_FOLDER, ...folders])],
          ...(!options.actor && { root: storage.root }),
        },
      };
    }
    if (route.kind === 'archive-folder-select') return this.selectArchiveFolder(body, options);
    if (route.kind === 'discover') {
      if (options.actor?.source === 'telegram')
        throw new CameraError('Поиск камер доступен в веб-панели', 403);
      return {
        status: 200,
        data: await this.discovery.scan(body, options, cameras[0]?.host),
      };
    }
    if (route.kind === 'profiles') {
      return { status: 200, data: await this.profiles(body, options) };
    }
    if (route.kind === 'create') {
      if (cameras.length >= MAX_CAMERAS)
        throw new CameraError(`Можно добавить не более ${MAX_CAMERAS} камер`, 409);
      const camera = { ...readCameraConfig(body), id: randomUUID(), revision: 1 };
      this.store.save([...cameras, camera]);
      this.reconcileRecorder();
      return { status: 201, data: this.view(camera, true) };
    }
    const { baseRevision, ...input } = body;
    const current = this.find(route.id, baseRevision, true);
    if (route.kind === 'remove') {
      requireEmpty(input);
      if (this.recordingsPaused)
        throw new CameraError(
          'После восстановления хаба подтвердите диск для видеозаписей перед удалением камеры',
          409,
        );
      this.store.beginRemoval(current.id);
      this.reconcileRecorder();
      const cleanupPending = !(await this.cleanupArchive(current.id));
      if (cleanupPending) this.scheduleArchiveCleanup();
      return cleanupPending
        ? { status: 202, data: { ok: true, cleanupPending } }
        : { status: 200, data: { ok: true } };
    }
    if (current.revision === Number.MAX_SAFE_INTEGER)
      throw new CameraError('Достигнут предел версий настроек камеры', 409);
    const next = {
      ...readCameraConfig(input, current),
      id: current.id,
      revision: current.revision + 1,
    };
    this.store.save(cameras.map((camera) => (camera.id === current.id ? next : camera)));
    this.reconcileRecorder();
    void this.cancel(current.id);
    return { status: 200, data: this.view(next, true) };
  }

  /** Change only the destination, leaving other form drafts and live streams alone. */
  private async selectArchiveFolder(
    body: Record<string, unknown>,
    options: DispatchOptions,
  ): Promise<DispatchResult> {
    const { folder, id, baseRevision, ...extra } = body;
    requireEmpty(extra);
    if (!cameraArchiveFolder(folder)) throw new CameraError('Выберите папку в хранилище записей');
    if (id !== undefined || baseRevision !== undefined) {
      if (!cameraId(id)) throw new CameraError('Укажите камеру');
      this.find(id, baseRevision, true);
    }
    await this.recorder.archiveStorage.ensureFolder(folder);
    if (this.closed || options.signal?.aborted) throw new CameraError('Выбор папки отменён', 408);
    if (id === undefined) return { status: 200, data: { folder } };

    // Directory I/O can overlap a camera edit or removal. Re-read the current revision and list.
    const current = this.find(id, baseRevision, true);
    if (current.recording?.folder === folder)
      return { status: 200, data: { folder, camera: this.view(current, true) } };
    if (current.revision === Number.MAX_SAFE_INTEGER)
      throw new CameraError('Достигнут предел версий настроек камеры', 409);
    const recording = current.recording ?? {
      enabled: false,
      channel: current.channel,
      retentionDays: DEFAULT_CAMERA_RETENTION_DAYS,
    };
    const updated = {
      ...current,
      recording: { ...recording, folder },
      revision: current.revision + 1,
    };
    this.store.save(this.store.cameras.map((camera) => (camera.id === id ? updated : camera)));
    this.reconcileRecorder();
    return { status: 200, data: { folder, camera: this.view(updated, true) } };
  }

  /** @brief Prepare the camera list and public runtime state. */
  private view(camera: StoredCamera, owner: boolean): CameraView {
    const view = cameraView(camera, owner);
    if (camera.recording) view.recordingStatus = this.recorder.status(camera);
    return view;
  }

  /** @brief Resolve a configured camera by ID. */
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

  /** @brief Reconcile capture workers after a settings change. */
  private reconcileRecorder(): void {
    this.recorder.reconcile(this.store.cameras);
  }

  /** @brief Remove archive data belonging to retired cameras. */
  private cleanupArchive(id: string): Promise<boolean> {
    const active = this.removals.get(id);
    if (active) return active;
    const cleanup = this.cancel(id)
      .then(async () => {
        await this.recorder.removeCamera(id);
        this.store.finishRemoval(id);
        return true;
      })
      .catch(() => false)
      .finally(() => this.removals.delete(id));
    this.removals.set(id, cleanup);
    return cleanup;
  }

  /** @brief Retry previously interrupted archive removal. */
  private retryArchiveCleanup(): void {
    if (this.closed) return;
    let pending: readonly string[];
    try {
      pending = this.store.pendingRemovals;
    } catch {
      return;
    }
    if (!pending.length) return;
    void Promise.all(pending.map((id) => this.cleanupArchive(id))).then((results) => {
      if (results.some((cleaned) => !cleaned)) this.scheduleArchiveCleanup();
    });
  }

  /** @brief Schedule deferred cleanup of managed recording files. */
  private scheduleArchiveCleanup(): void {
    if (this.closed || this.cleanupTimer) return;
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = undefined;
      this.retryArchiveCleanup();
    }, ARCHIVE_CLEANUP_RETRY_MS).unref();
  }

  /** @brief Cancel ongoing work for the selected camera. */
  private cancel(cameraId: string): Promise<void> {
    for (const { id, abort } of this.active.values()) if (id === cameraId) abort.abort();
    return this.streams.cancel(cameraId);
  }

  /** @brief Return the available playback profiles. */
  private async profiles(
    body: Record<string, unknown>,
    options: DispatchOptions,
  ): Promise<CameraProfileDiscovery> {
    const { id, baseRevision, ...input } = body;
    if ((id !== undefined && !cameraId(id)) || (id === undefined && baseRevision !== undefined))
      throw new CameraError('Некорректный идентификатор камеры');
    const current = typeof id === 'string' ? this.find(id, baseRevision, true) : undefined;
    const config = readCameraConfig(input, current, true);
    if (config.protocol === 'rtsp') return { profiles: rtspProfiles() };
    return this.discoverProfiles(config, options, current);
  }

  /** @brief Request supported profiles from the camera. */
  private async discoverProfiles(
    config: CameraConfig,
    options: DispatchOptions,
    current?: StoredCamera,
  ): Promise<CameraProfileDiscovery> {
    const discovered = await this.run(
      config.host,
      options,
      'Не удалось получить каналы ONVIF. Проверьте адрес, порт и учётную запись камеры',
      (signal) => this.backend.listChannels(cameraSource(config), signal),
      current?.id,
    );
    if (!discovered.length) return { profiles: [] };
    const profiles = readCameraProfiles(discovered, config.protocol);
    if (!current || !sameCameraConnection(config, current)) return { profiles };
    // Discovery completes asynchronously and can race with a settings edit or removal.
    this.find(current.id, current.revision, true);
    this.store.save(
      this.store.cameras.map((camera) =>
        camera.id === current.id ? { ...camera, profiles } : camera,
      ),
    );
    return { profiles, saved: true };
  }

  /** @brief Return a still image for the selected camera and channel. */
  private async snapshot(
    camera: StoredCamera,
    options: DispatchOptions,
    snapshot: CameraSnapshotOptions,
  ): Promise<CameraSnapshot> {
    const jpeg = await this.captureFrame(camera, options, snapshot);
    return { jpeg: jpeg.toString('base64'), capturedAt: new Date().toISOString() };
  }

  /** @brief Capture a single frame using the configured backend. */
  private async captureFrame(
    camera: StoredCamera,
    options: DispatchOptions,
    {
      quality: photoQuality = 'high',
      channel,
      alarm = false,
    }: CameraSnapshotOptions & {
      alarm?: boolean;
    },
  ): Promise<Buffer> {
    const source = { ...cameraSource(camera, channel), photoQuality };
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
