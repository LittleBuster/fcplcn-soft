'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { constants, existsSync } = require('node:fs');
const { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, unlink, writeFile } = require('node:fs/promises');
const { availableParallelism, homedir, tmpdir } = require('node:os');
const path = require('node:path');
const { BuildLogParser, ToolsLogParser } = require('./build-log.cjs');
const { FlashLogParser, FLASH_RETRY_MESSAGE } = require('./flash-log.cjs');
const { flashTools } = require('./flash-tools.cjs');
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

// Match firmware/partitions.csv and the CLI's sector-aligned limits. Never
// write a merged image across NVS (0x9000–0xefff) or into the second OTA slot.
const flashLayout = [
  ['0x0', 0x8000, 'bootloader/bootloader.bin'],
  ['0x8000', 0x1000, 'partition_table/partition-table.bin'],
  ['0xf000', 0x2000, 'ota_data_initial.bin'],
  ['0x20000', 0x600000],
];

async function bundleSegments(source, directory) {
  // Sizes are for progress only. The CLI still verifies and stages its own copy.
  try {
    const { name } = JSON.parse(await readFile(path.join(source, 'config/product.json'), 'utf8'));
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return null;
    const segments = await Promise.all(flashLayout.map(async ([offset, limit, file = `${name}.bin`]) => {
      const entry = await lstat(path.join(directory, file));
      if (!entry.isFile() || !entry.size || entry.size > limit) return null;
      return { offset, size: entry.size };
    }));
    return segments.every(Boolean) ? segments : null;
  } catch {
    return null;
  }
}

function binarySegments(binary) {
  const expected = binary?.kind === 'full' ? flashLayout : binary?.kind === 'app' ? flashLayout.slice(2) : null;
  if (!expected || !Array.isArray(binary.segments) || binary.segments.length !== expected.length)
    throw new Error('Неверный набор сегментов прошивки FCPLCn.');
  return expected.map(([offset, limit], index) => {
    const segment = binary.segments[index];
    const data = segment?.data;
    if (segment?.offset !== offset || !Buffer.isBuffer(data) || !data.length || data.length > limit)
      throw new Error(`Неверный адрес или размер сегмента прошивки FCPLCn (${offset}).`);
    if (offset === '0xf000' && !data.equals(Buffer.alloc(limit, 0xff)))
      throw new Error('Неверные начальные данные OTA прошивки FCPLCn.');
    return { offset, data, size: data.length };
  });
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
  constructor({ sourceDir, projectRoot, onOutput = () => {}, onState = () => {}, onProgress = () => {} }) {
    this.source = path.resolve(sourceDir);
    this.projectRoot = projectRoot;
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
    const [sdkReady, { local, binary }] = await Promise.all([
      windows ? windowsSdkReady() : exists(path.join(sdkPath, 'export.sh')),
      flashTools(this.source, this.projectRoot),
    ]);
    const flashReady = Boolean(local.python);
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
      missingFlashTools: local.missing,
      binaryReady: Boolean(binary.python),
      missingBinaryTools: binary.missing,
    };
  }

  async execute(action, { profile, port, baud, binary } = {}) {
    if (!actions.has(action)) return failure('Неизвестная операция прошивки.');
    if (this.busy) return failure('Дождитесь завершения текущей операции.');

    let finished;
    const operation = { action, child: null, cancelled: false, timer: null, killTask: null };
    operation.done = new Promise((resolve) => {
      finished = resolve;
    });
    this.operation = operation;
    let parser =
      action === 'build'
        ? new BuildLogParser(this.onProgress)
        : action === 'tools'
          ? new ToolsLogParser(this.onProgress)
          : null;
    const failed = (message, code = 1) => ({
      ...failure(message, code),
      ...(parser?.diagnostics && !operation.cancelled ? { diagnostics: parser.diagnostics(message) } : {}),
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
      if (action === 'flash') {
        if (!validPort(port) || (windows && !port.startsWith('COM')))
          return failure('Выберите локальный USB-порт ПЛК.');
        if (!Number.isInteger(baud) || baud < 115200 || baud > 2000000)
          return failure('Укажите скорость прошивки от 115200 до 2000000 бод.');
        if (binary !== undefined) {
          const result = await this.flashBinary(operation, environment, binary, port, baud);
          return operation.cancelled ? failure('Операция прервана.', 130) : result;
        }
      }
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
        args.push('--port', port, '--baud', String(baud), '--yes');
        const segments = await bundleSegments(this.source, environment.FCPLCN_BASE_DIST_DIR);
        // Let the first esptool write line start progress. Older CLIs without
        // address output keep the indeterminate display and normal operation log.
        if (segments) parser = this.flashParser(operation, segments, baud);
      }
      if (operation.cancelled) return failure('Операция прервана.', 130);

      const command = windows
        ? windowsCommand(windowsScript(), this.source, windowsRoot(), action, { profile, port, baud }, environment)
        : { executable: '/bin/bash', args };
      const outcome = await this.runCommand(operation, command, environment, parser);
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

  flashParser(operation, segments, baud, retry = false) {
    return new FlashLogParser(segments, { baud, retry }, (event) => {
      if (!operation.cancelled) this.onProgress(event);
    });
  }

  async flashBinary(operation, environment, binary, port, baud) {
    const segments = binarySegments(binary);
    const { binary: tools } = await flashTools(this.source, this.projectRoot);
    const executable = tools.python;
    if (!executable)
      return failure(`Перед записью установите инструменты ESP (${tools.missing.join(' и ')}) в FCPLCn Flasher.`);
    const directory = await mkdtemp(path.join(tmpdir(), 'fcplcn-flash-'));
    try {
      const files = [];
      for (const { offset, data } of segments) {
        if (operation.cancelled) return failure('Операция прервана.', 130);
        const file = path.join(directory, `${offset}.bin`);
        await writeFile(file, data, { flag: 'wx', mode: 0o600 });
        files.push(offset, file);
      }
      if (operation.cancelled) return failure('Операция прервана.', 130);
      this.onOutput(`FCPLCn: Запись прошивки из файла на ${port}, ${baud} бод.\n`);
      for (const speed of baud === 460800 ? [460800, 115200] : [baud]) {
        if (speed !== baud) this.onOutput(FLASH_RETRY_MESSAGE + '\n');
        if (operation.cancelled) return failure('Операция прервана.', 130);
        const args = [
          '-I', '-u', '-X', 'utf8', '-m', 'esptool', '--chip', 'esp32s3', '--port', port, '--baud', String(speed),
          '--before', 'default-reset', '--after', 'hard-reset', 'write-flash',
          '--flash-mode', 'dio', '--flash-size', '16MB', '--flash-freq', '80m', ...files,
        ];
        const command = { executable, args, cwd: directory };
        const parser = this.flashParser(operation, segments, speed, speed !== baud);
        parser.start();
        if (operation.cancelled) return failure('Операция прервана.', 130);
        const { code, error } = await this.runCommand(operation, command, environment, parser);
        parser.finish();
        if (operation.cancelled) return failure('Операция прервана.', 130);
        if (code === 0) return { ok: true, code: 0 };
        // Match the CLI: retry only esptool serial/fatal errors at 460800.
        if (!error && speed === 460800 && (code === 1 || code === 2)) continue;
        const message = speed === baud
          ? `Не удалось записать прошивку на ${speed} бод (код ${code ?? '—'}).`
          : `Запись на 460800 и 115200 бод не удалась. Код последней попытки — ${code ?? '—'}.`;
        return failure(error || `${message} Проверьте доступ к порту и режим загрузки ПЛК.`, code ?? 1);
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async runCommand(operation, command, environment, parser) {
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd ?? this.source,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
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
    return new Promise((resolve) => {
      let error;
      child.once('error', (reason) => {
        error = reason.message;
      });
      child.once('close', (code) => {
        if (!operation.cancelled) operation.child = null;
        resolve({ code, error });
      });
    });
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
