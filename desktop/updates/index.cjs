'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { workspacePrefix } = require('./identity.cjs');
const { assetName, findUpdate, downloadUpdate, createElectronFetch } = require('./release.cjs');
const { prepareUpdateInstall } = require('./install.cjs');

// The new renderer has drawn its first usable screen. Only a marker in the
// updater's private directory can authorize discarding the previous version.
async function confirmStartup(app, file, version) {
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
      (process.platform !== 'win32' && (entry.uid !== process.getuid() || entry.mode & 0o077)) ||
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
function createHomeUpdater({
  app,
  net,
  onProgress = () => {},
  fetchImpl = createElectronFetch(net),
  prepare = prepareUpdateInstall,
  environment = process.env,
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
  let checking;
  let available;
  let operation;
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

  async function install(update, request) {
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
        : { ok: false, error: error.message || 'Не удалось установить обновление.' };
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
    async start(version) {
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
