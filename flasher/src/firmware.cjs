'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { constants, existsSync } = require('node:fs');
const { access, lstat, mkdir, readFile, readdir, realpath, rmdir, unlink, writeFile } = require('node:fs/promises');
const { availableParallelism, homedir, tmpdir } = require('node:os');
const path = require('node:path');
const { BuildLogParser, ToolsLogParser } = require('./build-log.cjs');
const { asciiWindowsPath, windowsRoot, windowsCommand, windowsTaskkillCommand } = require('./windows-paths.cjs');

const actions = new Set(['tools', 'build', 'flash', 'clean']);

function commandEnvironment() {
  const environment = { ...process.env };
  if (process.platform !== 'win32') {
    const search = (environment.PATH || '').split(path.delimiter).filter(Boolean);
    const system = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    if (process.platform === 'darwin') {
      const brew = process.arch === 'arm64' ? '/opt/homebrew' : '/usr/local';
      search.unshift(path.join(brew, 'opt/python@3.12/libexec/bin'), path.join(brew, 'bin'));
      system.push('/opt/homebrew/bin');
    }
    environment.PATH = [...new Set([...search, ...system])].join(path.delimiter);
  }
  environment.PYTHONUTF8 = '1';
  environment.PYTHONUNBUFFERED = '1';
  environment.NO_COLOR = '1';
  environment.TERM = 'dumb';
  return environment;
}

async function exists(file, mode = constants.F_OK) {
  try {
    await access(file, mode);
    return true;
  } catch {
    return false;
  }
}

function validPort(port) {
  return (
    typeof port === 'string' &&
    /^(?:\/dev\/(?:[A-Za-z0-9._+:-]+\/)*[A-Za-z0-9._+:-]+|COM[1-9][0-9]*)$/.test(port) &&
    !port.split('/').some((part) => part === '.' || part === '..')
  );
}

function buildDirectory(source, profile) {
  // Keep the build cache specific to this source tree. CMake does not allow
  // a cache created for one source directory to be reused against another.
  const identifier = createHash('sha256').update(source).digest('hex').slice(0, 16);
  if (process.platform === 'win32') {
    return path.join(windowsRoot(), 'build', `flasher-${identifier}`, profile);
  }
  const preferred = path.join(homedir(), 'esp/build/fcplcn');
  const root = /^[\x20-\x7e]+$/.test(preferred) ? preferred : tmpdir();
  if (!/^[\x20-\x7e]+$/.test(root))
    throw new Error('Для ESP-IDF нужен каталог сборки с ASCII-путём.');
  return path.join(root, `flasher-${identifier}`, profile);
}

function validProfile(profile) {
  return typeof profile === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile);
}

async function existingEntry(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function containsPath(directory, target) {
  const relative = path.relative(directory, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function checkBuildParent(build, source) {
  const parent = path.dirname(build);
  // The cache root and per-source directory must not redirect deletion into
  // another source tree. The profile entry itself may be a symlink, which is
  // removed as a link without inspecting its target.
  for (const directory of [path.dirname(parent), parent]) {
    const entry = await existingEntry(directory);
    if (entry && !entry.isDirectory())
      throw new Error(`Недопустимый каталог сборки: ${directory}`);
  }
  await mkdir(parent, { recursive: true });
  const [actualParent, actualSource] = await Promise.all([realpath(parent), realpath(source)]);
  const target = path.join(actualParent, path.basename(build));
  if (containsPath(actualSource, target) || containsPath(target, actualSource))
    throw new Error('Каталог сборки пересекается с каталогом исходников.');
  return target;
}

async function collectBuildEntries(file, entry, files) {
  if (entry.isDirectory()) {
    for (const child of await readdir(file)) {
      const target = path.join(file, child);
      await collectBuildEntries(target, await lstat(target), files);
    }
  }
  // Postorder: files and symlinks are unlinked; directories are only removed
  // after their listed contents are gone. Never traverse linked directories.
  files.push({ file, directory: entry.isDirectory() });
}

async function cleanBuild(build, source, onProgress) {
  const label = 'Очистка каталога сборки';
  const progress = (fields) => onProgress({ phase: 'clean', label, ...fields });
  progress({ detail: 'Подсчёт файлов…' });
  const target = await checkBuildParent(build, source);
  const marker = `${target}.cold`;
  const previous = await existingEntry(marker);
  if (previous && !previous.isFile()) throw new Error(`Недопустимая отметка полной сборки: ${marker}`);
  const files = [];
  const root = await existingEntry(target);
  if (root) await collectBuildEntries(target, root, files);
  progress({ completed: 0, total: files.length, detail: files.length ? 'Удаление файлов…' : 'Каталог сборки уже пуст.' });
  let last = 0;
  let shownObject = false;
  for (const [index, entry] of files.entries()) {
    if (entry.directory) await rmdir(entry.file);
    else await unlink(entry.file);
    const now = Date.now();
    const objectFile = !entry.directory && /\.o(?:bj)?$/i.test(entry.file);
    if ((objectFile && !shownObject) || index + 1 === files.length || now - last >= 30) {
      progress({ completed: index + 1, total: files.length, detail: path.relative(target, entry.file) || path.basename(target) });
      shownObject ||= objectFile;
      last = now;
    }
  }
  // Exclusive creation avoids following a marker symlink and overwriting a
  // different file. Existing markers survive retries and application restarts.
  if (target !== await checkBuildParent(build, source)) throw new Error('Путь каталога сборки был изменён.');
  try {
    await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST' || !(await lstat(marker)).isFile()) throw error;
  }
}

async function windowsSdkReady() {
  try {
    const manifest = JSON.parse((await readFile(path.join(windowsRoot(), 'tools', 'toolchain.json'), 'utf8')).replace(/^\uFEFF/, ''));
    if (manifest.schemaVersion !== 1 ||
        ![manifest.sdk, manifest.activation, manifest.python].every(asciiWindowsPath)) return false;
    const version = await readFile(path.join(manifest.sdk, 'tools/cmake/version.cmake'), 'utf8');
    if (!/set\(IDF_VERSION_MAJOR\s+6\)/.test(version) || !/set\(IDF_VERSION_MINOR\s+1\)/.test(version)) return false;
    return (await Promise.all([
      exists(path.join(manifest.sdk, 'tools/idf.py')),
      exists(manifest.activation),
      exists(manifest.python),
    ])).every(Boolean);
  } catch {
    return false;
  }
}

function windowsScript() {
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'windows', 'firmware.ps1');
    if (existsSync(bundled)) return bundled;
  }
  return path.join(__dirname, '../windows/firmware.ps1');
}

function failure(error, code = 1) {
  return { ok: false, code, error };
}

class FirmwareService {
  constructor({ sourceDir, onOutput = () => {}, onState = () => {}, onProgress = () => {} }) {
    this.source = path.resolve(sourceDir);
    this.onOutput = onOutput;
    this.onState = onState;
    this.onProgress = onProgress;
    this.operation = null;
  }

  get busy() {
    return this.operation !== null;
  }

  async profiles() {
    const file = path.join(this.source, 'config/firmware-profiles.json');
    const catalogue = JSON.parse(await readFile(file, 'utf8'));
    return Object.entries(catalogue).filter(([id]) => validProfile(id)).map(([id, name]) => ({ id, name }));
  }

  bundle(profile) {
    const dist = path.join(this.source, 'firmware/dist');
    return profile === 'fcplcn-161608-1v0' ? dist : path.join(dist, profile);
  }

  async info() {
    const profiles = await this.profiles();
    const environment = commandEnvironment();
    const sdk = environment.ESP_IDF_SDK_DIR || path.join(homedir(), 'esp/esp-idf-v6.1');
    const sdkPath = sdk.startsWith('~/') ? path.join(homedir(), sdk.slice(2)) : sdk;
    const windows = process.platform === 'win32';
    const [sdkReady, flashReady] = await Promise.all([
      windows ? windowsSdkReady() : exists(path.join(sdkPath, 'export.sh')),
      exists(path.join(this.source, windows ? 'tools/esp/.venv/Scripts/python.exe' : 'tools/esp/.venv/bin/python'), constants.X_OK),
    ]);
    const detailed = await Promise.all(
      profiles.map(async (profile) => {
        const bundle = this.bundle(profile.id);
        const [manifest, checksums, cold] = await Promise.all([
          exists(path.join(bundle, 'firmware-profile.json')),
          exists(path.join(bundle, 'SHA256SUMS')),
          existingEntry(`${buildDirectory(this.source, profile.id)}.cold`),
        ]);
        return { ...profile, bundle, bundleReady: manifest && checksums, ...(cold?.isFile() ? { coldBuildPending: true } : {}) };
      }),
    );
    return {
      profiles: detailed,
      source: this.source,
      toolchainReady: sdkReady && flashReady,
      sdkReady,
      flashReady,
    };
  }

  async execute(action, { profile, port, baud } = {}) {
    if (!actions.has(action)) return failure('Неизвестная операция прошивки.');
    if (this.busy) return failure('Дождитесь завершения текущей операции.');

    let finished;
    const operation = { action, child: null, cancelled: false, timer: null, killTask: null };
    operation.done = new Promise((resolve) => {
      finished = resolve;
    });
    this.operation = operation;
    const parser =
      action === 'build'
        ? new BuildLogParser(this.onProgress)
        : action === 'tools'
          ? new ToolsLogParser(this.onProgress)
          : null;
    const failed = (message, code = 1) => ({
      ...failure(message, code),
      ...(parser && !operation.cancelled ? { diagnostics: parser.diagnostics(message) } : {}),
    });

    try {
      this.onState({ action, running: true });
      parser?.start();
      const environment = commandEnvironment();
      if (action === 'build') {
        environment.NINJA_STATUS = '[%f/%t] ';
        environment.IDF_PY_BUILD_JOBS ||= String(availableParallelism());
      }
      const windows = process.platform === 'win32';
      if (windows && !asciiWindowsPath(this.source))
        return failed('Для ESP-IDF нужен каталог исходников с ASCII-путём без пробелов.');
      const args = [path.join(this.source, 'install.sh'), 'firmware', action];
      let coldMarker;
      if (action !== 'tools') {
        const profiles = await this.profiles();
        if (!validProfile(profile) || !profiles.some(({ id }) => id === profile))
          return failed('Выберите профиль платы.');
        const build = buildDirectory(this.source, profile);
        if (action === 'clean') {
          await cleanBuild(build, this.source, this.onProgress);
          return { ok: true, code: 0 };
        }
        args.push('--profile', profile);
        environment.FCPLCN_BASE_BUILD_DIR = build;
        environment.FCPLCN_BASE_DIST_DIR = this.bundle(profile);
        if (action === 'build' && (await existingEntry(`${build}.cold`))?.isFile()) {
          coldMarker = `${build}.cold`;
          environment.CCACHE_DISABLE = '1';
        }
      }
      if (action === 'flash') {
        if (!validPort(port) || (windows && !port.startsWith('COM')))
          return failure('Выберите локальный USB-порт ПЛК.');
        if (!Number.isInteger(baud) || baud < 115200 || baud > 2000000) {
          return failure('Укажите скорость прошивки от 115200 до 2000000 бод.');
        }
        args.push('--port', port, '--baud', String(baud), '--yes');
      }
      if (operation.cancelled) return failure('Операция прервана.', 130);

      const command = windows
        ? windowsCommand(windowsScript(), this.source, windowsRoot(), action, { profile, port, baud }, environment)
        : { executable: '/bin/bash', args };
      const child = spawn(command.executable, command.args, {
        cwd: this.source,
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !windows,
        windowsHide: true,
      });
      operation.child = child;
      for (const [name, stream] of [
        ['stdout', child.stdout],
        ['stderr', child.stderr],
      ]) {
        stream.setEncoding('utf8');
        stream.on('data', (data) => {
          parser?.accept(data, name);
          this.onOutput(data);
        });
      }
      const outcome = await new Promise((resolve) => {
        let error;
        child.once('error', (reason) => {
          error = reason.message;
        });
        child.once('close', (code) => resolve({ code, error }));
      });
      parser?.finish();
      if (operation.cancelled) return failure('Операция прервана.', 130);
      if (outcome.code === 0) {
        if (coldMarker) {
          try {
            await unlink(coldMarker);
          } catch (error) {
            if (error.code !== 'ENOENT') this.onOutput(`Не удалось снять отметку полной сборки: ${error.message}\n`);
          }
        }
        return { ok: true, code: 0 };
      }
      const error = outcome.error || `Операция завершилась с кодом ${outcome.code ?? '—'}.`;
      return failed(
        action === 'tools'
          ? error +
              (windows
                ? ' Проверьте доступ к каталогам установки ESP-IDF и повторите подготовку.'
                : ' Если требуется sudo, подготовьте инструменты в терминале командой ./install.sh firmware tools.')
          : error,
        outcome.code ?? 1,
      );
    } catch (error) {
      return failed(error.message);
    } finally {
      clearTimeout(operation.timer);
      if (operation.killTask) await operation.killTask;
      if (operation.cancelled && process.platform !== 'win32') this.signalGroup(operation, 'SIGKILL');
      this.operation = null;
      try {
        this.onState({ action, running: false });
      } finally {
        finished();
      }
    }
  }

  signalGroup(operation, signal) {
    const pid = operation.child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH')
        this.onOutput(`Не удалось остановить процесс: ${error.message}\n`);
    }
  }

  terminateWindowsTree(operation) {
    const { executable, args } = windowsTaskkillCommand(operation.child.pid);
    return new Promise((resolve) => {
      const killer = spawn(executable, args, { stdio: 'ignore', windowsHide: true });
      killer.once('error', () => resolve(false));
      killer.once('close', (code) => resolve(code === 0));
    }).then((successful) => {
      if (!successful && operation.child.exitCode === null && operation.child.signalCode === null) {
        this.onOutput('Не удалось завершить дерево процессов Windows. Останавливаю основной процесс.\n');
        operation.child.kill();
      }
    });
  }

  stop() {
    const operation = this.operation;
    if (!operation) return Promise.resolve();
    if (operation.action === 'clean') return operation.done;
    if (!operation.cancelled) {
      operation.cancelled = true;
      if (operation.child?.pid) {
        if (process.platform === 'win32') {
          operation.killTask = this.terminateWindowsTree(operation);
        } else {
          // The detached command owns a process group, including Python, Ninja
          // and the compiler processes. Never signal unrelated shell sessions.
          this.signalGroup(operation, 'SIGTERM');
          operation.timer = setTimeout(() => this.signalGroup(operation, 'SIGKILL'), 2500);
        }
      }
    }
    return operation.done;
  }
}

module.exports = { FirmwareService };
