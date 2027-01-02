/**
 * @file service.ts
 * @brief Offline backup operations shared by the local web service and the installer.
 */
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../../shared/node/service-log.js';
import type { Product } from '../../shared/types.js';
import type { HubConfig } from '../config.js';
import { BackupError, checkSpace, maxBytes, pack, unpack, type ArchiveInfo } from './archive.js';
import {
  activateDatabase,
  databaseBytes,
  exportDatabase,
  finishDatabase,
  rollbackDatabase,
  stageDatabase,
  supportsDatabaseSchema,
} from './database.js';
import {
  allowedFile,
  atomic,
  currentFileBytes,
  dir,
  exists,
  installFiles,
  json,
  lockAccounts,
  recordingsPath,
  recordingsReady,
  refreshEditorRevisions,
  snapshotFiles,
  syncDir,
  syncTree,
  validateFiles,
} from './files.js';

type State = {
  phase: 'active' | 'transfer' | 'switching' | 'reverting' | 'committed';
  restoredAt?: string;
  recordingsPaused?: boolean;
  enableRecordings?: boolean;
  recordingStorage?: string;
  pendingRecordingStorage?: string;
};
/** @brief Remove temporary backup resources after an operation. */
const remove = (path: string) => rm(path, { force: true, recursive: true });
const ttl = 15 * 60_000;
const cleanupPending =
  'Хаб восстановлен. Очистка после восстановления не завершена. Хаб повторит её при запуске, проверке ZIP или подготовке к переносу.';

/** @brief Coordinate consistent export, staged restore and rollback. */
export class HubBackups {
  readonly root: string;
  private readonly marker: string;
  private readonly previous: string;
  private readonly incoming: string;
  private preview?: { id: string; schema: number; expires: number; timeout: NodeJS.Timeout };
  private state: State = { phase: 'active' };
  busy = false;
  pausedForBackup = false;
  /** @brief Reserve separate areas for incoming files, rollback state and the restore marker. */
  constructor(
    readonly config: HubConfig,
    readonly product: Product,
  ) {
    this.root = join(config.dataDir, '.portable');
    this.marker = join(this.root, 'state.json');
    this.previous = join(this.root, 'previous');
    this.incoming = join(this.root, 'incoming');
  }
  /** @brief Report whether an interrupted restore needs attention. */
  get recovery() {
    return ['switching', 'reverting'].includes(this.state.phase);
  }
  /** @brief Expose the current backup transfer state. */
  get transfer() {
    return this.state.phase === 'transfer';
  }
  /** @brief Check whether maintenance blocks normal operations. */
  get maintenance() {
    return this.recovery || this.transfer;
  }
  /** @brief Report whether camera recording is paused for restore. */
  get recordingsPaused() {
    // A lost CLI reply can leave the previous volume mounted with the new
    // retention policy. Recording and pruning need consent for this mount.
    const storage = this.state.recordingStorage;
    return (
      Boolean(this.state.recordingsPaused) ||
      (storage !== undefined && storage !== recordingsPath(this.config))
    );
  }
  /** @brief Describe backup availability and recovery progress. */
  async status() {
    return {
      transfer: this.transfer,
      recovery: this.recovery,
      busy: this.busy,
      recordingsPath: recordingsPath(this.config),
      recordingsReady: await recordingsReady(this.config),
      recordingsPaused: this.recordingsPaused,
      restoredAt: this.state.restoredAt,
      ...(this.state.phase === 'committed' && { error: cleanupPending }),
    };
  }
  /** @brief Persist the recovery checkpoint. */
  private async save(next: State) {
    // Enter maintenance as soon as the marker is visible. Keep the previous
    // recording consent and restore time for undo until the commit is durable.
    await atomic(this.marker, JSON.stringify(next) + '\n', 0o600, () => {
      if (next.phase !== 'committed' && next.phase !== 'active') this.state = next;
    });
    this.state = next;
  }
  /** @brief Recover the last backup state during startup. */
  async open() {
    await dir(this.root);
    if (await exists(this.marker)) {
      const saved = await json(this.marker);
      if (!['active', 'transfer', 'switching', 'reverting', 'committed'].includes(saved?.phase))
        throw new BackupError('Не удалось определить этап восстановления хаба.');
      this.state = saved;
    }
    await this.finish();
    await remove(join(this.root, 'saving'));
    if (!this.recovery) await this.discard();
    for (const name of await readdir(this.root))
      if (/^(export|upload)-[a-f0-9-]{36}(\.zip)?$/.test(name)) await remove(join(this.root, name));
    return this;
  }
  /** @brief Remove the current staged import. */
  async discard() {
    clearTimeout(this.preview?.timeout);
    this.preview = undefined;
    // A pending post-commit cleanup owns this path even in the caller's finally block.
    if (!this.recovery && this.state.phase !== 'committed') await remove(this.incoming);
  }
  /** @brief Collect a consistent filesystem and database snapshot. */
  private async snapshot(folder: string) {
    const paths = await snapshotFiles(this.config, folder);
    const db = join(folder, 'db');
    const history = this.config.databaseUrl
      ? await exportDatabase(this.config.databaseUrl, await dir(db))
      : { schema: 0 };
    if (this.config.databaseUrl) for (const name of await readdir(db)) paths.push('db/' + name);
    let bytes = 0;
    for (const name of paths) {
      const size = (await stat(join(folder, name))).size;
      if (!allowedFile(this.config, name, size))
        throw new BackupError('Обнаружен неподдерживаемый файл копии.');
      bytes += size;
    }
    return { paths, history, bytes };
  }
  /** @brief Estimate spare space needed for a safe restore. */
  private async safetyBytes() {
    return (
      (await currentFileBytes(this.config)) +
      (this.config.databaseUrl ? await databaseBytes(this.config.databaseUrl) : 0)
    );
  }
  /** @brief Export a prepared snapshot to the caller. */
  async export(
    password: string,
    transfer: boolean,
    mqttHost: string,
    offline?: <T>(task: () => Promise<T>) => Promise<T>,
  ) {
    if (this.maintenance) throw new BackupError('Сначала завершите обслуживание хаба.', 409);
    if (transfer) await this.finish(true);
    const folder = await dir(join(this.root, 'export-' + randomUUID()));
    const file = folder + '.zip';
    try {
      const capture = async () => {
        await checkSpace(folder, await this.safetyBytes());
        return lockAccounts(this.config, () => this.snapshot(folder));
      };
      const { paths, history, bytes } = await (offline ? offline(capture) : capture());
      await checkSpace(folder, bytes);
      const { historyFrom, historyTo } = await validateFiles(this.config, this.product, folder);
      const info: ArchiveInfo = {
        historyFrom,
        historyTo,
        ...history,
        createdAt: new Date().toISOString(),
        version:
          this.config.hubVersion ??
          JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'))
            .version,
        mqttHost,
        mqttPort: this.config.mqttPublishedPort || 1883,
        recordingsPath: recordingsPath(this.config),
      };
      await pack(file, folder, paths, info, this.product, this.config.mode, password);
      await unpack(file, this.product, this.config.mode, password, (name, size) =>
        allowedFile(this.config, name, size),
      );
      if (transfer) await this.save({ ...this.state, phase: 'transfer' });
      return {
        file,
        name:
          this.product.name +
          '-Hub-' +
          info.createdAt.slice(0, 19).replace(/[-:]/g, '').replace('T', '-') +
          '.zip',
      };
    } catch (error) {
      await remove(file);
      throw error;
    } finally {
      await remove(folder);
    }
  }

  /** @brief Validate an archive and prepare a restore preview. */
  async inspect(
    stream: AsyncIterable<Uint8Array>,
    password: string,
    size?: number,
    expectedHash?: string,
  ) {
    if (this.maintenance) throw new BackupError('Сначала завершите обслуживание хаба.', 409);
    if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes))
      throw new BackupError('Недопустимый размер ZIP.', 413);
    await this.finish(true);
    await this.discard();
    const id = randomUUID();
    const path = join(this.root, 'upload-' + id + '.zip');
    const hash = createHash('sha256');
    await checkSpace(this.root, size || 0);
    try {
      const file = await open(path, 'wx', 0o600);
      let total = 0;
      try {
        for await (const part of stream) {
          total += part.length;
          if (total > maxBytes) throw new BackupError('Слишком большой ZIP.', 413);
          if (!size && total % (8 * 1024 * 1024) < part.length)
            await checkSpace(this.root, part.length);
          hash.update(part);
          await file.writeFile(part);
        }
      } finally {
        await file.close();
      }
      const sha256 = hash.digest('hex');
      if (
        (size !== undefined && total !== size) ||
        (expectedHash !== undefined && expectedHash !== sha256)
      )
        throw new BackupError('ZIP изменился после проверки.');
      const { manifest, bytes } = await unpack(
        path,
        this.product,
        this.config.mode,
        password,
        (name, length) => allowedFile(this.config, name, length),
        await dir(this.incoming),
      );
      const {
        schema,
        createdAt,
        version,
        mqttHost,
        mqttPort,
        recordingsPath,
        historyFrom,
        historyTo,
      } = manifest;
      const url = this.config.databaseUrl;
      if (url ? !supportsDatabaseSchema(schema) : schema !== 0)
        throw new BackupError('Версия схемы базы данных несовместима с этим хабом.');
      const counts = await validateFiles(this.config, this.product, this.incoming);
      const reserve = await this.safetyBytes();
      await checkSpace(this.root, bytes * 2 + reserve);
      if (url) {
        try {
          await stageDatabase(url, join(this.incoming, 'db'), schema);
          await rollbackDatabase(url);
        } catch {
          throw new BackupError(
            'Пробное восстановление PostgreSQL не прошло проверку. Проверьте версию хаба и место в базе.',
          );
        }
      }
      const timeout = setTimeout(() => {
        if (this.preview?.id === id) void this.discard().catch(() => {});
      }, ttl).unref();
      this.preview = { id, schema, expires: Date.now() + ttl, timeout };
      return {
        id,
        sha256,
        createdAt,
        version,
        ...counts,
        mqttHost,
        mqttPort,
        recordingsPath,
        historyFrom,
        historyTo,
        requiredBytes: total + bytes * 3 + reserve + 32 * 1024 ** 2,
      };
    } catch (error) {
      await this.discard();
      throw error;
    } finally {
      await remove(path);
    }
  }
  /** @brief Require the current preview ID before accepting a restore. */
  checkPreview(id: unknown) {
    if (
      this.maintenance ||
      !this.preview ||
      this.preview.id !== id ||
      this.preview.expires <= Date.now()
    )
      throw new BackupError('Срок проверки истёк. Загрузите ZIP ещё раз.', 409);
    return this.preview.schema;
  }
  /** @brief Start restoration of the confirmed preview. */
  async restore(id: unknown, enableRecordings: boolean) {
    const schema = this.checkPreview(id);
    clearTimeout(this.preview?.timeout);
    this.preview = undefined;
    try {
      await lockAccounts(this.config, async () => {
        if (enableRecordings && !(await recordingsReady(this.config)))
          throw new BackupError('Проверьте диск и права на папку видеозаписей.');
        const safe = join(this.root, 'saving');
        await remove(safe);
        await checkSpace(this.root, await this.safetyBytes());
        await this.snapshot(await dir(safe));
        await syncTree(safe);
        await refreshEditorRevisions(this.incoming, safe);
        await syncTree(this.incoming);
        await remove(this.previous);
        await rename(safe, this.previous);
        await syncDir(this.root);
        const url = this.config.databaseUrl;
        if (url) await stageDatabase(url, join(this.incoming, 'db'), schema);
        await this.save({
          ...this.state,
          phase: 'switching',
          enableRecordings,
          pendingRecordingStorage: enableRecordings ? recordingsPath(this.config) : undefined,
        });
        await this.apply();
      });
    } finally {
      await remove(join(this.root, 'saving'));
      await this.discard();
    }
  }
  /** @brief Apply staged files and database changes. */
  private async apply() {
    try {
      const enableRecordings =
        this.state.enableRecordings &&
        this.state.pendingRecordingStorage === recordingsPath(this.config);
      if (enableRecordings && !(await recordingsReady(this.config)))
        throw new BackupError('Диск видеозаписей недоступен.');
      await validateFiles(this.config, this.product, this.incoming);
      await installFiles(this.config, this.incoming, true);
      if (this.config.databaseUrl) await activateDatabase(this.config.databaseUrl);
      await this.save({
        phase: 'committed',
        restoredAt: new Date().toISOString(),
        recordingsPaused: !enableRecordings,
        recordingStorage: enableRecordings ? this.state.pendingRecordingStorage : undefined,
      });
    } catch (error) {
      await this.undo();
      throw error;
    }
    await this.finish();
  }
  /** @brief A committed restore is usable. Only a new transfer or import requires the old slot. */
  private async finish(required = false) {
    if (this.state.phase !== 'committed') return;
    try {
      await remove(this.incoming);
      if (this.config.databaseUrl) await finishDatabase(this.config.databaseUrl);
      await this.save({ ...this.state, phase: 'active' });
    } catch {
      // Keep the checkpoint until cleanup succeeds, including across a service restart.
      log.warn('BACKUP', cleanupPending);
      if (required) throw new BackupError(cleanupPending, 503);
    }
  }
  /** @brief Roll back a failed restore to its previous state. */
  private async undo() {
    await this.save({ ...this.state, phase: 'reverting' });
    if (this.config.databaseUrl) await rollbackDatabase(this.config.databaseUrl);
    await installFiles(this.config, this.previous, false);
    await this.save({
      ...this.state,
      phase: 'active',
      enableRecordings: undefined,
      pendingRecordingStorage: undefined,
    });
    await this.discard();
  }
  /** @brief Continue or reverse an interrupted maintenance operation. */
  async resume(action: 'cancel' | 'rollback' | 'continue' | 'recordings') {
    if (action === 'cancel' && this.transfer) return this.save({ ...this.state, phase: 'active' });
    if (action === 'recordings' && !this.maintenance && this.recordingsPaused) {
      if (!(await recordingsReady(this.config)))
        throw new BackupError('Хранилище записей недоступно.');
      return this.save({
        ...this.state,
        recordingsPaused: false,
        recordingStorage: recordingsPath(this.config),
      });
    }
    if (this.recovery && (action === 'rollback' || action === 'continue'))
      return lockAccounts(this.config, () =>
        action === 'rollback' || this.state.phase === 'reverting' ? this.undo() : this.apply(),
      );
    throw new BackupError('Операция недоступна на текущем этапе.', 409);
  }
}
