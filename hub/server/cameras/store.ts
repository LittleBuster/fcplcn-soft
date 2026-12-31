/**
 * @file store.ts
 * @brief Atomically retain private camera settings in the hub's backed-up data volume.
 */
import { readCameraFile, writeCameraFile } from './files.js';
import { isRecord } from '../../shared/controller-items.js';
import { identifier } from '../../src/protocol/registry-state.js';
import {
  cameraId,
  CameraError,
  MAX_CAMERAS,
  readCameraProfiles,
  readCameraRecording,
  readStoredCamera,
  type StoredCamera,
} from './config.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CAMERA_BINDINGS = 1024;
const unavailable = 'Не удалось прочитать или сохранить настройки камер на хабе';

export interface StoredCameraBinding {
  deviceId: string;
  zoneId: string;
  cameraId: string;
}

interface CameraStoreState {
  cameras: StoredCamera[];
  bindings: StoredCameraBinding[];
  pendingRemovals: string[];
}

/** @brief Decode saved camera-to-security associations. */
function readBindings(value: unknown, cameraIds: Set<string>): StoredCameraBinding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CAMERA_BINDINGS)
    throw new Error('Invalid security camera bindings');
  const keys = new Set<string>();
  return value.map((input: unknown) => {
    if (!isRecord(input) || Object.keys(input).length !== 3)
      throw new Error('Invalid security camera binding');
    const { deviceId, zoneId, cameraId: id } = input;
    if (
      !identifier(deviceId, 103) ||
      !/^fcplcn-[a-zA-Z0-9_-]{1,96}$/.test(deviceId) ||
      !identifier(zoneId, 32) ||
      !cameraId(id) ||
      !cameraIds.has(id)
    )
      throw new Error('Invalid security camera binding');
    const key = `${deviceId}/${zoneId}`;
    if (keys.has(key)) throw new Error('Duplicate security camera binding');
    keys.add(key);
    return { deviceId, zoneId, cameraId: id };
  });
}

/** @brief Persist camera settings and pending archive removals. */
export class CameraStore {
  private value: CameraStoreState = { cameras: [], bindings: [], pendingRemovals: [] };
  private unavailable = false;

  /** @brief Mark unreadable camera settings unavailable to guard against accidental replacement. */
  constructor(private readonly directory?: string) {
    if (!directory) return;
    try {
      this.value = this.read(directory);
    } catch {
      this.unavailable = true;
    }
  }

  /** @brief Return saved camera connection settings. */
  get cameras(): readonly StoredCamera[] {
    if (this.unavailable) throw new CameraError(unavailable, 503);
    return this.value.cameras;
  }

  /** @brief Read configured security-to-camera associations. */
  get bindings(): readonly StoredCameraBinding[] {
    if (this.unavailable) throw new CameraError(unavailable, 503);
    return this.value.bindings;
  }

  /** @brief List archive deletions that still require cleanup. */
  get pendingRemovals(): readonly string[] {
    if (this.unavailable) throw new CameraError(unavailable, 503);
    return this.value.pendingRemovals;
  }

  /** @brief Persist a revised camera configuration. */
  save(cameras: readonly StoredCamera[], bindings = this.bindings): void {
    this.saveState(cameras, bindings, this.pendingRemovals);
  }

  /** @brief Record a pending removal before touching archive files. */
  beginRemoval(id: string): void {
    if (this.pendingRemovals.length >= MAX_CAMERAS)
      throw new CameraError('Дождитесь очистки архивов удалённых камер', 503);
    this.saveState(
      this.cameras.filter((camera) => camera.id !== id),
      this.bindings,
      [...this.pendingRemovals, id],
    );
  }

  /** @brief Retire the removal entry after archive cleanup. */
  finishRemoval(id: string): void {
    this.saveState(
      this.cameras,
      this.bindings,
      this.pendingRemovals.filter((pending) => pending !== id),
    );
  }

  /** @brief Save camera configuration and cleanup state together. */
  private saveState(
    cameras: readonly StoredCamera[],
    bindings: readonly StoredCameraBinding[],
    pendingRemovals: readonly string[],
  ): void {
    if (this.unavailable) throw new CameraError(unavailable, 503);
    const ids = new Set(cameras.map(({ id }) => id));
    const next = {
      cameras: [...cameras],
      bindings: bindings.filter(({ cameraId }) => ids.has(cameraId)),
      pendingRemovals: [...pendingRemovals],
    };
    if (this.directory) this.write(this.directory, next);
    this.value = next;
  }

  /** @brief Validate the camera store loaded from disk. */
  private read(directory: string): CameraStoreState {
    const value = readCameraFile(directory, 'cameras.json', MAX_FILE_BYTES);
    if (value === undefined) return { cameras: [], bindings: [], pendingRemovals: [] };
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      !Array.isArray(value.cameras) ||
      value.cameras.length > MAX_CAMERAS
    )
      throw new Error('Invalid camera store');
    const cameras = value.cameras.map(readStoredCamera);
    const ids = new Set(cameras.map(({ id }) => id));
    if (ids.size !== cameras.length) throw new Error('Duplicate camera identifier');
    const { recordings } = value;
    if (recordings !== undefined) {
      if (!isRecord(recordings) || Object.keys(recordings).some((id) => !ids.has(id)))
        throw new Error('Invalid camera recording settings');
      for (const camera of cameras) {
        const settings = readCameraRecording(recordings[camera.id], camera.protocol);
        if (settings) camera.recording = settings;
      }
    }
    const { profiles } = value;
    if (profiles !== undefined) {
      if (!isRecord(profiles) || Object.keys(profiles).some((id) => !ids.has(id)))
        throw new Error('Invalid camera profiles');
      for (const camera of cameras)
        if (Object.hasOwn(profiles, camera.id))
          camera.profiles = readCameraProfiles(profiles[camera.id], camera.protocol);
    }
    const { pendingRemovals = [] } = value;
    if (
      !Array.isArray(pendingRemovals) ||
      pendingRemovals.length > MAX_CAMERAS ||
      new Set(pendingRemovals).size !== pendingRemovals.length ||
      pendingRemovals.some((id) => !cameraId(id) || ids.has(id))
    )
      throw new Error('Invalid pending camera removals');
    return { cameras, bindings: readBindings(value.bindings, ids), pendingRemovals };
  }

  /** @brief Replace the saved camera store. */
  private write(directory: string, state: CameraStoreState): void {
    let renamed = false;
    try {
      // Keep metadata separate from the connection entries understood by older releases.
      const recordings = Object.fromEntries(
        state.cameras.flatMap(({ id, recording }) => (recording ? [[id, recording]] : [])),
      );
      const profiles = Object.fromEntries(
        state.cameras.flatMap(({ id, profiles }) => (profiles ? [[id, profiles]] : [])),
      );
      const cameras = state.cameras.map(
        ({ recording: _recording, profiles: _profiles, ...connection }) => connection,
      );
      writeCameraFile(
        directory,
        'cameras.json',
        MAX_FILE_BYTES,
        {
          version: 1,
          cameras,
          bindings: state.bindings,
          recordings,
          profiles,
          pendingRemovals: state.pendingRemovals,
        },
        () => {
          renamed = true;
        },
      );
    } catch {
      // If the rename succeeded, a restart must recover the authoritative file.
      if (renamed) this.unavailable = true;
      throw new CameraError(unavailable, 503);
    }
  }
}
