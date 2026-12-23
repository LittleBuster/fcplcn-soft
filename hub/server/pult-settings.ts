/** @file Independent local pult preferences. Saving them never issues PLC commands. */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { PultSettingsView, PultTemperatureSource } from '../shared/pult.js';
import { isTileLayout, maxTileRevision, type TileLayout } from '../shared/tile-layout.js';
import type { DeviceView } from '../shared/types.js';

const deviceIdPattern = /^fcplcn-[a-zA-Z0-9_-]{1,96}$/;
const itemIdPattern = /^[a-zA-Z0-9_-]{1,32}$/;
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const keys = (value: Record<string, unknown>, expected: string[]) =>
  Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));
const settingsKeys = (value: Record<string, unknown>, required: string[]) =>
  keys(
    value,
    Object.hasOwn(value, 'secondaryTemperatureSource')
      ? [...required, 'secondaryTemperatureSource']
      : required,
  );
const revision = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const name = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  Buffer.byteLength(value) <= 256 &&
  !/[\x00-\x1f\x7f]/.test(value);
const reference = (
  value: unknown,
): value is Record<string, unknown> & { deviceId: string; itemId: string } =>
  object(value) &&
  typeof value.deviceId === 'string' &&
  deviceIdPattern.test(value.deviceId) &&
  typeof value.itemId === 'string' &&
  itemIdPattern.test(value.itemId);
const source = (value: unknown): value is PultTemperatureSource =>
  object(value) &&
  keys(value, ['deviceId', 'itemId', 'deviceName', 'itemName']) &&
  reference(value) &&
  name(value.deviceName) &&
  name(value.itemName);
type TemperatureRef = Pick<PultTemperatureSource, 'deviceId' | 'itemId'>;
const selection = (value: unknown): value is TemperatureRef | null =>
  value === null || (reference(value) && keys(value, ['deviceId', 'itemId']));
const sameSensor = (a?: TemperatureRef | null, b?: TemperatureRef | null) =>
  !!a && !!b && a.deviceId === b.deviceId && a.itemId === b.itemId;
const fail = (message: string, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

/** Both preferences use atomic replacement but have separate files and revision sequences. */
class PultFile {
  readonly path?: string;
  constructor(directory: string | undefined, filename: 'pult.json' | 'tile-layout.json') {
    if (directory) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.path = join(directory, filename);
    }
  }

  protected read(limit: number): unknown {
    if (!this.path) return undefined;
    const information = lstatSync(this.path, { throwIfNoEntry: false });
    if (!information) return undefined;
    if (!information.isFile() || information.nlink !== 1 || information.size > limit)
      throw new Error('Настройки пульта должны храниться в обычном приватном файле');
    try {
      return JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      throw new Error('Повреждён файл настроек пульта; данные сохранены без изменений');
    }
  }

  /** Commit memory only once the atomic rename has committed the same document. */
  protected write(value: PultSettingsView | TileLayout, committed: () => void): void {
    if (!this.path) {
      committed();
      return;
    }
    const information = lstatSync(this.path, { throwIfNoEntry: false });
    if (information && (!information.isFile() || information.isSymbolicLink()))
      throw new Error('Небезопасный файл настроек пульта');
    const temporary = this.path + '.next-' + randomBytes(6).toString('hex');
    let fd: number | undefined;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ version: 1, ...value }) + '\n');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, this.path);
      committed();
      const parent = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(temporary, { force: true });
    }
  }
}

export class PultSettingsStore extends PultFile {
  constructor(directory?: string) {
    super(directory, 'pult.json');
  }

  load(): PultSettingsView {
    const saved = this.read(4096);
    if (saved === undefined) return { revision: 0, temperatureSource: null };
    if (
      !object(saved) ||
      !settingsKeys(saved, ['version', 'revision', 'temperatureSource']) ||
      saved.version !== 1 ||
      !revision(saved.revision) ||
      (saved.temperatureSource !== null && !source(saved.temperatureSource)) ||
      (saved.secondaryTemperatureSource != null && !source(saved.secondaryTemperatureSource)) ||
      sameSensor(saved.temperatureSource, saved.secondaryTemperatureSource)
    )
      throw new Error('Неподдерживаемый формат настроек пульта; данные сохранены без изменений');
    chmodSync(this.path!, 0o600);
    return {
      revision: saved.revision,
      temperatureSource: saved.temperatureSource,
      ...(saved.secondaryTemperatureSource && {
        secondaryTemperatureSource: saved.secondaryTemperatureSource,
      }),
    };
  }

  save(value: PultSettingsView, committed: () => void): void {
    this.write(value, committed);
  }
}

export const tileLayoutBytes = 384 * 1024;
export class TileLayoutStore extends PultFile {
  constructor(directory: string) {
    super(directory, 'tile-layout.json');
  }

  load(): TileLayout {
    const saved = this.read(tileLayoutBytes);
    if (saved === undefined) return { revision: 0, order: [] };
    if (object(saved) && saved.version === 1) {
      const { version, ...layout } = saved;
      if (isTileLayout(layout)) return layout;
    }
    throw new Error('Повреждена раскладка пульта');
  }

  update(input: Record<string, unknown>): TileLayout {
    if (!isTileLayout(input) || input.revision === maxTileRevision)
      throw fail('Укажите текущую версию раскладки и до 2048 плиток без повторов');
    // Keep comparison and atomic rename in the same event-loop turn, across all LAN sessions.
    if (input.revision !== this.load().revision)
      throw fail('Раскладка уже изменена. Обновите список плиток.', 409);
    const next = { revision: input.revision + 1, order: input.order };
    this.write(next, () => {});
    return next;
  }
}

/** Revisioned hub preference; a missing selected sensor never silently selects a different one. */
export class PultSettings {
  private readonly store: PultSettingsStore;
  private value: PultSettingsView;
  constructor(directory?: string) {
    this.store = new PultSettingsStore(directory);
    this.value = this.store.load();
  }

  snapshot(): PultSettingsView {
    return structuredClone(this.value);
  }

  private resolve(
    target: TemperatureRef | null,
    devices: DeviceView[],
  ): PultTemperatureSource | null {
    if (!target) return null;
    const device = devices.find((entry) => entry.id === target.deviceId);
    const items = device?.controllers.meteo?.data.items;
    const item = Array.isArray(items)
      ? items.find((entry) => object(entry) && entry.id === target.itemId)
      : undefined;
    if (device && object(item)) {
      const deviceName = device.name || device.id;
      const itemName = typeof item.name === 'string' && item.name ? item.name : target.itemId;
      if (!name(deviceName) || !name(itemName))
        throw fail('Слишком длинное или некорректное имя выбранного датчика');
      return { ...target, deviceName, itemName };
    }
    // Keep an existing offline sensor even if the two positions are swapped.
    for (const previous of [this.value.temperatureSource, this.value.secondaryTemperatureSource])
      if (previous && sameSensor(previous, target)) return previous;
    throw fail('Выбранный датчик температуры не найден');
  }

  update(body: Record<string, unknown>, devices: DeviceView[]): PultSettingsView {
    if (
      !settingsKeys(body, ['baseRevision', 'temperatureSource']) ||
      !revision(body.baseRevision) ||
      !selection(body.temperatureSource) ||
      (body.secondaryTemperatureSource !== undefined && !selection(body.secondaryTemperatureSource))
    )
      throw fail('Выберите контроллер и датчик температуры');
    if (body.baseRevision !== this.value.revision)
      throw fail('Настройки пульта уже изменены. Обновите их перед сохранением.', 409);
    if (this.value.revision === Number.MAX_SAFE_INTEGER)
      throw fail('Достигнут предел ревизий настроек пульта', 409);
    // Legacy clients edit only the first position. Explicit null clears the second.
    const secondary =
      body.secondaryTemperatureSource === undefined
        ? this.value.secondaryTemperatureSource
        : this.resolve(body.secondaryTemperatureSource, devices);
    if (sameSensor(body.temperatureSource, secondary))
      throw fail('Выберите два разных датчика температуры');
    const next: PultSettingsView = {
      revision: this.value.revision + 1,
      temperatureSource: this.resolve(body.temperatureSource, devices),
      ...(secondary && { secondaryTemperatureSource: secondary }),
    };
    this.store.save(next, () => {
      this.value = next;
    });
    return this.snapshot();
  }
}
