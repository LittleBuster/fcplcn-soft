/**
 * @file index.cts
 * @brief Update coordination and startup confirmation.
 */
'use strict';

const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const { workspacePrefix } = require('./identity.cts');
const {
  assetName,
  findUpdate,
  downloadUpdate,
  createElectronFetch,
}: import('./release.cts').Api = require('./release.cts');
const { prepareUpdateInstall }: import('./install.cts').Api = require('./install.cts');

// The new renderer has drawn its first usable screen. Only a marker in the
// updater's private directory can authorize discarding the previous version.
/** @brief Notify the installer that this Home build started. */
async function confirmStartup(
  app: Electron.App,
  file: string | undefined,
  version: string | undefined,
) {
  if (
    !app.isPackaged ||
    !file ||
    !path.isAbsolute(file) ||
    path.basename(file) !== 'relaunch-ready'
  )
    return;
  try {
    const parent = path.dirname(file);
    const [temp, directory, entry] = await Promise.all([
      fs.realpath(app.getPath('temp')),
      fs.realpath(parent),
      fs.lstat(parent),
    ]);
    if (
      !entry.isDirectory() ||
      (process.platform !== 'win32' && (entry.uid !== process.getuid!() || entry.mode & 0o077)) ||
      path.dirname(directory) !== temp ||
      !path.basename(directory).startsWith(workspacePrefix) ||
      !(await fs.lstat(path.join(directory, 'helper-ready'))).isFile()
    )
      return;
    if (version !== app.getVersion()) {
      // The helper sees an exit without acknowledgement and rolls back.
      app.quit();
      return;
    }
    await fs.writeFile(path.join(directory, 'relaunch-ready'), version + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  } catch {
    // The helper will report the failed acknowledgement and retain the backup.
  }
}

// Only the main process selects URLs, filenames, platform and install destination.
// IPC exposes a summary of the verified feed entry, never accepts a release from the UI.
/** @brief Coordinate discovery, download and native update installation. */
function createHomeUpdater({
  app,
  net,
  onProgress = () => {},
  fetchImpl = createElectronFetch(net),
  prepare = prepareUpdateInstall,
  environment = process.env,
}: {
  app: Electron.App;
  net: Electron.Net;
  onProgress?: (data: {
    phase: string;
    detail?: string;
    received?: number;
    total?: number;
  }) => void;
  fetchImpl?: ReturnType<typeof createElectronFetch>;
  prepare?: typeof prepareUpdateInstall;
  environment?: NodeJS.ProcessEnv;
}) {
  const readyMarker = environment.FCPLCN_HOME_UPDATE_RELAUNCH_READY;
  const expectedVersion = environment.FCPLCN_HOME_UPDATE_VERSION;
  let installError = environment.FCPLCN_HOME_UPDATE_ERROR?.slice(0, 1000);
  delete environment.FCPLCN_HOME_UPDATE_RELAUNCH_READY;
  delete environment.FCPLCN_HOME_UPDATE_VERSION;
  delete environment.FCPLCN_HOME_UPDATE_ERROR;

  const currentVersion = app.getVersion();
  const supported = Boolean(
    app.isPackaged && assetName(currentVersion, process.platform, process.arch),
  );
  const idle = { currentVersion, supported, available: false };
  let acknowledged;
  let checking: Promise<typeof idle & { error?: string }> | undefined;
  let available: import('./release.cts').Update | undefined;
  type Operation = {
    controller: AbortController;
    installing: boolean;
    promise?: Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
  };
  let operation: Operation | undefined;
  let quitting = false;

  async function check() {
    if (installError) {
      const result = { ...idle, error: installError, installError };
      installError = undefined;
      return result;
    }
    if (!supported || quitting) return idle;
    if (operation) return { ...idle, error: 'Дождитесь окончания обновления.' };
    if (checking) return checking;
    available = undefined;
    checking = findUpdate({ currentVersion, fetchImpl })
      .then(
        (update) => {
          if (!update) return idle;
          available = update;
          return {
            currentVersion,
            supported,
            available: true,
            version: update.version,
            size: update.asset.size,
            releaseUrl: update.releaseUrl,
          };
        },
        (error) => ({ ...idle, error: 'Не удалось проверить обновления. ' + error.message }),
      )
      .finally(() => {
        checking = undefined;
      });
    return checking;
  }

  async function install(update: import('./release.cts').Update, request: Operation) {
    const signal = request.controller.signal;
    let directory;
    let plan;
    try {
      directory = await fs.mkdtemp(path.join(app.getPath('temp'), workspacePrefix));
      let lastProgress = 0;
      const file = await downloadUpdate(update, {
        directory,
        signal,
        fetchImpl,
        onProgress(progress) {
          const now = Date.now();
          if (
            progress.phase !== 'download' ||
            progress.received === progress.total ||
            now - lastProgress >= 100
          ) {
            lastProgress = now;
            onProgress(progress);
          }
        },
      });
      signal.throwIfAborted();
      request.installing = true;
      onProgress({ phase: 'install', detail: 'Подготовка приложения к обновлению…' });
      plan = await prepare({ file, version: update.version, workDirectory: directory });
      onProgress({ phase: 'install', detail: 'Перезапуск приложения…' });
      await plan.launch();
      // The detached helper owns staging and cleanup after this point.
      quitting = true;
      app.quit();
      return { ok: true };
    } catch (error) {
      return signal.aborted
        ? { ok: false, cancelled: true, error: 'Обновление отменено.' }
        : { ok: false, error: (error as Error).message || 'Не удалось установить обновление.' };
    } finally {
      if (!quitting) {
        await plan?.cleanup().catch(() => {});
        if (directory)
          await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
      operation = undefined;
    }
  }

  return {
    ready() {
      acknowledged ??= confirmStartup(app, readyMarker, expectedVersion);
      return acknowledged;
    },
    check,
    async start(version: string) {
      if (operation || quitting) return { ok: false, error: 'Обновление уже выполняется.' };
      if (!supported || !available || version !== available.version)
        return { ok: false, error: 'Проверьте наличие обновлений ещё раз.' };
      operation = { controller: new AbortController(), installing: false };
      operation.promise = install(available, operation);
      return operation.promise;
    },
    async cancel() {
      if (operation && !operation.installing) operation.controller.abort();
      await operation?.promise;
    },
    get busy() {
      return Boolean(operation);
    },
    get quitting() {
      return quitting;
    },
  };
}

module.exports = { createHomeUpdater };
