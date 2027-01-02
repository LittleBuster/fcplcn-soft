/**
 * @file monitor.ts
 * @brief Personal monitor grids. Only the authenticated cloud actor selects a user namespace.
 */
import { monitorPatch, type MonitorScreen, type MonitorView } from '../../shared/cameras.js';
import type { CloudActor } from '../../shared/cloud.js';
import { isRecord } from '../../shared/controller-items.js';
import { CameraError, cameraRevision, type StoredCamera } from './config.js';
import { readCameraFile, writeCameraFile } from './files.js';

type StoredScreen = MonitorScreen & { owner: string };
const ownerPattern = /^(?:local|cloud:[a-zA-Z0-9_-]{1,128})$/;
const maxBytes = 1024 * 1024;
const maxScreens = 1024;

/** @brief Validate persisted monitor grid layouts. */
export function readMonitorFile(value: unknown) {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== (value.revisionFloor === undefined ? 2 : 3) ||
    (value.revisionFloor !== undefined && !cameraRevision(value.revisionFloor)) ||
    value.version !== 1 ||
    !Array.isArray(value.screens) ||
    value.screens.length > maxScreens
  )
    throw new Error('Invalid camera monitor file');
  const revisionFloor = value.revisionFloor ?? 0;
  const keys = new Set<string>();
  const screens = value.screens.map((entry: unknown) => {
    if (!isRecord(entry) || Object.hasOwn(entry, 'baseRevision')) throw new Error('Invalid screen');
    const { owner, revision, ...settings } = entry;
    const patch = { ...settings, baseRevision: revision };
    if (
      typeof owner !== 'string' ||
      !ownerPattern.test(owner) ||
      !cameraRevision(revision) ||
      revision <= revisionFloor ||
      !monitorPatch(patch)
    )
      throw new Error('Invalid camera monitor screen');
    const key = owner + '/' + patch.screen;
    if (keys.has(key)) throw new Error('Duplicate camera monitor screen');
    keys.add(key);
    return {
      owner,
      revision,
      layout: patch.layout,
      screen: patch.screen,
      cameras: patch.cameras,
      ...(patch.name && { name: patch.name }),
    };
  });
  return { screens, revisionFloor };
}

/** @brief Manage monitor grids separately for each viewer. */
export class CameraMonitorStore {
  private screens: StoredScreen[] | undefined;
  private readonly revisionFloor: number = 0;

  /** @brief Recover a usable monitor layout even if the optional layout file is damaged. */
  constructor(private readonly directory?: string) {
    try {
      const file = directory
        ? readCameraFile(directory, 'camera-monitor.json', maxBytes)
        : undefined;
      if (file === undefined) this.screens = [];
      else {
        const saved = readMonitorFile(file);
        this.screens = saved.screens;
        this.revisionFloor = saved.revisionFloor;
      }
    } catch {
      // A damaged optional preference file must not disable live video or be overwritten.
    }
  }

  /** @brief Read the current viewer’s monitor grid settings. */
  settings(
    actor: CloudActor | undefined,
    cameras: readonly StoredCamera[],
    body?: Record<string, unknown>,
  ): MonitorView {
    const owner = actor ? 'cloud:' + actor.userId : 'local';
    if (actor?.source || !ownerPattern.test(owner))
      throw new CameraError('Нет доступа к монитору', 403);
    if (!this.screens) throw new CameraError('Не удалось прочитать раскладки камер на хабе', 503);
    const ids = new Set(cameras.map(({ id }) => id));
    const visible = (id: string) => (ids.has(id) ? id : '');
    if (body) {
      if (!monitorPatch(body) || body.cameras.some((id) => id !== visible(id)))
        throw new CameraError('Проверьте раскладку и выбранные камеры');
      const { screen, baseRevision, layout } = body;
      const previous = this.screens.find(
        (entry) => entry.owner === owner && entry.screen === screen,
      );
      // Zero still means an empty slot to the client. A recreated screen must
      // start above every revision a tab could have seen before the restore.
      const revision = (previous?.revision ?? this.revisionFloor) + 1;
      if (baseRevision !== (previous?.revision ?? 0) || !Number.isSafeInteger(revision))
        throw new CameraError(
          'Раскладка изменилась на другом устройстве. Откройте монитор заново.',
          409,
        );
      if (!previous && this.screens.length >= maxScreens)
        throw new CameraError('Достигнут предел числа экранов на хабе', 409);
      const next = this.screens
        .filter((entry) => entry !== previous)
        .map((entry) => ({ ...entry, cameras: entry.cameras.map(visible) }));
      // Older clients omit the optional name. An explicit empty string removes it.
      const name = body.name ?? previous?.name;
      next.push({
        owner,
        screen,
        revision,
        layout,
        cameras: [...body.cameras],
        ...(name && { name }),
      });
      const commit = () => {
        this.screens = next;
      };
      try {
        if (this.directory)
          writeCameraFile(
            this.directory,
            'camera-monitor.json',
            maxBytes,
            { version: 1, screens: next, revisionFloor: this.revisionFloor || undefined },
            commit,
          );
        else commit();
      } catch {
        throw new CameraError('Не удалось сохранить раскладку камер на хабе', 503);
      }
    }
    return {
      owner,
      screens: this.screens
        .filter((entry) => entry.owner === owner)
        .map(({ screen, revision, layout, cameras, name }) => ({
          screen,
          revision,
          layout,
          ...(name && { name }),
          cameras: cameras.map(visible),
        })),
    };
  }
}
