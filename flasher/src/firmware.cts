/**
 * @file firmware.cts
 * @brief Firmware project preparation, compilation, flashing and cancellation on the host OS.
 */
'use strict';
import { errorMessage, errorCode, portChangedMessage, PortSelectionError } from './errors.cjs';

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { BuildLogParser, ToolsLogParser } from './build-log.cjs';
import { FlashLogParser, FLASH_RETRY_MESSAGE } from './flash-log.cjs';
import { flashTools } from './flash-tools.cjs';
import {
  asciiWindowsPath,
  windowsRoot,
  windowsCommand,
  windowsTaskkillCommand,
} from './windows-paths.cjs';

import type {
  Action,
  Operation,
  PortInfo,
  Result,
  ProgressHandler,
  Progress,
  RunOptions,
  FirmwareImage,
} from './contracts.cjs';
import type { Segment } from './flash-log.cjs';
import type { ChildProcess } from 'node:child_process';
import type { Stats } from 'node:fs';

/** @brief Track one exclusive process and its cancellation state until cleanup finishes. */
interface ActiveOperation {
  action: Action;
  child: ChildProcess | null;
  cancelled: boolean;
  timer?: NodeJS.Timeout;
  killTask?: Promise<void>;
  done: Promise<void>;
}
type BuildEntry = { file: string; directory: boolean };
type Command = { executable: string; args: string[]; cwd?: string };
type Outcome = { code: number | null; error?: string };
type Parser = BuildLogParser | FlashLogParser;
/** @brief Connect the source directory to log, progress and state listeners. */
interface FirmwareOptions {
  sourceDir: string;
  projectRoot?: string;
  verifyPort?: (port: string, identity?: string) => Promise<PortInfo>;
  onOutput?: (text: string) => void;
  onProgress?: ProgressHandler;
  onState?: (operation: Operation) => void;
}

const actions = new Set(['tools', 'build', 'flash', 'clean']);
const projectChangedMessage = 'Проект изменился. Выберите исходники заново.';
const bundleChangedMessage =
  'Комплект прошивки изменился. Обновите сведения о проекте и повторите запись.';

/** @brief Build the environment for ESP-IDF and its managed Python environment. */
function commandEnvironment() {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  delete environment.FCPLCN_FLASH_PORT_IDENTITY;
  delete environment.FCPLCN_FLASH_BUNDLE_SHA256;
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

/** @brief Match firmware/tools/web_sources.py without running scripts from the selected project. */
async function webBuildStatus(source: string, environment: NodeJS.ProcessEnv) {
  const root = path.resolve(source, environment.FCPLCN_WEB_ROOT || 'firmware');
  const entries = await Promise.all(
    ['web/app.ts', 'setup_web/setup.ts'].map(async (entry) => {
      try {
        return (await stat(path.join(root, entry))).isFile();
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      }
    }),
  );
  if (!entries.some(Boolean)) return { nodeRequired: false, nodeReady: true };

  const candidates = new Set(['node']);
  if (process.platform === 'darwin') {
    for (const prefix of [environment.HOMEBREW_PREFIX, '/opt/homebrew', '/usr/local']) {
      if (!prefix) continue;
      candidates.add(path.join(prefix, 'opt/node@24/bin/node'));
      candidates.add(path.join(prefix, 'bin/node'));
    }
  }
  for (const executable of candidates) {
    const ready = await new Promise<boolean>((resolve) => {
      execFile(
        executable,
        ['--version'],
        {
          env: environment,
          timeout: 5000,
          windowsHide: true,
        },
        (error, stdout) => resolve(!error && Number(/^v?(\d+)\./.exec(stdout.trim())?.[1]) >= 24),
      );
    });
    if (ready) return { nodeRequired: true, nodeReady: true };
  }
  return { nodeRequired: true, nodeReady: false };
}

/** @brief Check whether a tool or build artifact is accessible. */
async function exists(file: string, mode: number = constants.F_OK) {
  try {
    await access(file, mode);
    return true;
  } catch {
    return false;
  }
}

/** @brief Identify the exact published bundle using the bytes the CLI will validate. */
async function bundleDigest(directory: string) {
  try {
    const bytes = await readFile(path.join(directory, 'SHA256SUMS'));
    return createHash('sha256').update(bytes).digest('hex');
  } catch {
    return undefined;
  }
}

/** @brief Validate serial device names for the current platform. */
function validPort(port: unknown): port is string {
  return (
    typeof port === 'string' &&
    /^(?:\/dev\/(?:[A-Za-z0-9._+:-]+\/)*[A-Za-z0-9._+:-]+|COM[1-9][0-9]*)$/.test(port) &&
    !port.split('/').some((part) => part === '.' || part === '..')
  );
}

// Match firmware/partitions.csv and the CLI's sector-aligned limits. Never
// write a merged image across NVS (0x9000–0xefff) or into the second OTA slot.
const flashLayout: [string, number, string?][] = [
  ['0x0', 0x8000, 'bootloader/bootloader.bin'],
  ['0x8000', 0x1000, 'partition_table/partition-table.bin'],
  ['0xf000', 0x2000, 'ota_data_initial.bin'],
  ['0x20000', 0x600000],
];

/** @brief Collect the expected flash offsets and lengths from a completed build. */
async function bundleSegments(source: string, directory: string) {
  // Sizes are for progress only. The CLI still verifies and stages its own copy.
  try {
    const { name } = JSON.parse(await readFile(path.join(source, 'config/product.json'), 'utf8'));
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return null;
    const segments = await Promise.all(
      flashLayout.map(async ([offset, limit, file = `${name}.bin`]) => {
        const entry = await lstat(path.join(directory, file));
        if (!entry.isFile() || !entry.size || entry.size > limit) return null;
        return { offset, size: entry.size };
      }),
    );
    return segments.every((segment) => segment !== null) ? segments : null;
  } catch {
    return null;
  }
}

/** @brief Validate offsets, lengths and data types again before writing a chosen image. */
function binarySegments(binary: FirmwareImage) {
  const expected =
    binary?.kind === 'full' ? flashLayout : binary?.kind === 'app' ? flashLayout.slice(2) : null;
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

/** @brief Resolve the profile-specific build location used by the firmware helper. */
function buildDirectory(source: string, profile: string) {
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

/** @brief Accept only safe profile identifiers for filesystem paths and CLI arguments. */
function validProfile(profile: unknown): profile is string {
  return typeof profile === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile);
}

/** @brief Inspect the entry itself so cleanup can detect symbolic links. */
async function existingEntry(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/** @brief Check whether a candidate path is inside the specified directory. */
function containsPath(directory: string, target: string) {
  const relative = path.relative(directory, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** @brief Prevent cleanup through a redirected or unsafe parent directory. */
async function checkBuildParent(build: string, source: string) {
  const parent = path.dirname(build);
  // The cache root and per-source directory must not redirect deletion into
  // another source tree. The profile entry itself may be a symlink, which is
  // removed as a link without inspecting its target.
  for (const directory of [path.dirname(parent), parent]) {
    const entry = await existingEntry(directory);
    if (entry && !entry.isDirectory()) throw new Error(`Недопустимый каталог сборки: ${directory}`);
  }
  await mkdir(parent, { recursive: true });
  const [actualParent, actualSource] = await Promise.all([realpath(parent), realpath(source)]);
  const target = path.join(actualParent, path.basename(build));
  if (containsPath(actualSource, target) || containsPath(target, actualSource))
    throw new Error('Каталог сборки пересекается с каталогом исходников.');
  return target;
}

/** @brief Enumerate the validated build artifacts eligible for cleanup. */
async function collectBuildEntries(file: string, entry: Stats, files: BuildEntry[]): Promise<void> {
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

/** @brief Remove only the requested build outputs and report cleanup progress. */
async function cleanBuild(build: string, source: string, onProgress: ProgressHandler) {
  const label = 'Очистка каталога сборки';
  const progress = (fields: Pick<Progress, 'detail' | 'completed' | 'total'>) =>
    onProgress({ phase: 'clean', label, ...fields });
  progress({ detail: 'Подсчёт файлов…' });
  const target = await checkBuildParent(build, source);
  const marker = `${target}.cold`;
  const previous = await existingEntry(marker);
  if (previous && !previous.isFile())
    throw new Error(`Недопустимая отметка полной сборки: ${marker}`);
  const files: BuildEntry[] = [];
  const root = await existingEntry(target);
  if (root) await collectBuildEntries(target, root, files);
  progress({
    completed: 0,
    total: files.length,
    detail: files.length ? 'Удаление файлов…' : 'Каталог сборки уже пуст.',
  });
  let last = 0;
  let shownObject = false;
  for (const [index, entry] of files.entries()) {
    if (entry.directory) await rmdir(entry.file);
    else await unlink(entry.file);
    const now = Date.now();
    const objectFile = !entry.directory && /\.o(?:bj)?$/i.test(entry.file);
    if ((objectFile && !shownObject) || index + 1 === files.length || now - last >= 30) {
      progress({
        completed: index + 1,
        total: files.length,
        detail: path.relative(target, entry.file) || path.basename(target),
      });
      shownObject ||= objectFile;
      last = now;
    }
  }
  // Exclusive creation avoids following a marker symlink and overwriting a
  // different file. Existing markers survive retries and application restarts.
  if (target !== (await checkBuildParent(build, source)))
    throw new Error('Путь каталога сборки был изменён.');
  try {
    await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST' || !(await lstat(marker)).isFile()) throw error;
  }
}

/** @brief Check for the installed Windows toolchain required to build from source. */
async function windowsSdkReady() {
  try {
    const manifest = JSON.parse(
      (await readFile(path.join(windowsRoot(), 'tools', 'toolchain.json'), 'utf8')).replace(
        /^\uFEFF/,
        '',
      ),
    );
    if (
      manifest.schemaVersion !== 1 ||
      ![manifest.sdk, manifest.activation, manifest.python].every(asciiWindowsPath)
    )
      return false;
    const version = await readFile(path.join(manifest.sdk, 'tools/cmake/version.cmake'), 'utf8');
    if (
      !/set\(IDF_VERSION_MAJOR\s+6\)/.test(version) ||
      !/set\(IDF_VERSION_MINOR\s+1\)/.test(version)
    )
      return false;
    return (
      await Promise.all([
        exists(path.join(manifest.sdk, 'tools/idf.py')),
        exists(manifest.activation),
        exists(manifest.python),
      ])
    ).every(Boolean);
  } catch {
    return false;
  }
}

/** @brief Locate the packaged PowerShell helper for the requested operation. */
function windowsScript() {
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'windows', 'firmware.ps1');
    if (existsSync(bundled)) return bundled;
  }
  return path.join(__dirname, '../../windows/firmware.ps1');
}

/** @brief Convert a host error into a failed firmware operation result. */
function failure(error: string, code = 1) {
  return { ok: false, code, error };
}

/** @brief Serialize project operations and coordinate child-process lifetimes. */
class FirmwareService {
  source: string;
  projectRoot?: string;
  verifyPort: FirmwareOptions['verifyPort'];
  onOutput: (text: string) => void;
  onState: (operation: Operation) => void;
  onProgress: ProgressHandler;
  operation: ActiveOperation | null;

  /** @brief Bind one source tree and its operation event callbacks. */
  constructor({
    sourceDir,
    projectRoot,
    verifyPort,
    onOutput = () => {},
    onState = () => {},
    onProgress = () => {},
  }: FirmwareOptions) {
    this.source = path.resolve(sourceDir);
    this.projectRoot = projectRoot;
    this.verifyPort = verifyPort;
    this.onOutput = onOutput;
    this.onState = onState;
    this.onProgress = onProgress;
    this.operation = null;
  }

  /** @brief Report whether a command still owns the project or USB port. */
  get busy() {
    return this.operation !== null;
  }

  /** @brief Read available board profiles from the project configuration. */
  async profiles() {
    const file = path.join(this.source, 'config/firmware-profiles.json');
    const catalogue: Record<string, string> = JSON.parse(await readFile(file, 'utf8'));
    return Object.entries(catalogue)
      .filter(([id]) => validProfile(id))
      .map(([id, name]) => ({ id, name }));
  }

  /** @brief Locate the packaged build output for a profile. */
  bundle(profile: string) {
    const dist = path.join(this.source, 'firmware/dist');
    return profile === 'fcplcn-161608-1v0' ? dist : path.join(dist, profile);
  }

  /** @brief Reject stale source selections and bundles republished under the same board profile. */
  async verifyBundle({ source, profile, bundleSha256 }: RunOptions) {
    if (source !== this.source) throw new Error(projectChangedMessage);
    if (
      !validProfile(profile) ||
      !bundleSha256 ||
      (await bundleDigest(this.bundle(profile))) !== bundleSha256
    )
      throw new Error(bundleChangedMessage);
  }

  /** @brief Collect project, SDK and binary flashing capabilities for the UI. */
  async info() {
    const profiles = await this.profiles();
    const environment = commandEnvironment();
    const sdk = environment.ESP_IDF_SDK_DIR || path.join(homedir(), 'esp/esp-idf-v6.1');
    const sdkPath = sdk.startsWith('~/') ? path.join(homedir(), sdk.slice(2)) : sdk;
    const windows = process.platform === 'win32';
    const [sdkReady, { local, binary }, web] = await Promise.all([
      windows ? windowsSdkReady() : exists(path.join(sdkPath, 'export.sh')),
      flashTools(this.source, this.projectRoot),
      webBuildStatus(this.source, environment),
    ]);
    const flashReady = Boolean(local.python);
    const detailed = await Promise.all(
      profiles.map(async (profile) => {
        const bundle = this.bundle(profile.id);
        const [manifest, bundleSha256, cold] = await Promise.all([
          exists(path.join(bundle, 'firmware-profile.json')),
          bundleDigest(bundle),
          existingEntry(`${buildDirectory(this.source, profile.id)}.cold`),
        ]);
        return {
          ...profile,
          bundle,
          bundleReady: Boolean(manifest && bundleSha256),
          ...(manifest && bundleSha256 ? { bundleSha256 } : {}),
          ...(cold?.isFile() ? { coldBuildPending: true } : {}),
        };
      }),
    );
    return {
      profiles: detailed,
      source: this.source,
      toolchainReady: sdkReady && flashReady && web.nodeReady,
      ...web,
      sdkReady,
      flashReady,
      missingFlashTools: local.missing,
      binaryReady: Boolean(binary.python),
      missingBinaryTools: binary.missing,
    };
  }

  /** @brief Validate an operation and keep its lock until retries and cleanup finish. */
  async execute(
    action: Action,
    {
      profile,
      source,
      bundleSha256,
      port,
      portIdentity,
      baud,
      binary,
    }: RunOptions & { binary?: FirmwareImage } = {},
  ): Promise<Result> {
    if (!actions.has(action)) return failure('Неизвестная операция прошивки.');
    if (this.busy) return failure('Дождитесь завершения текущей операции.');
    if (source !== undefined && source !== this.source) return failure(projectChangedMessage);

    const { promise: done, resolve: finished } = Promise.withResolvers<void>();
    const operation: ActiveOperation = { action, child: null, cancelled: false, done };
    this.operation = operation;
    let parser: Parser | null =
      action === 'build'
        ? new BuildLogParser(this.onProgress)
        : action === 'tools'
          ? new ToolsLogParser(this.onProgress)
          : null;
    const failed = (message: string, code = 1) => ({
      ...failure(message, code),
      ...(parser instanceof BuildLogParser && !operation.cancelled
        ? { diagnostics: parser.diagnostics(message) }
        : {}),
    });

    try {
      this.onState({ action, running: true });
      parser?.start();
      const environment = commandEnvironment();
      if (action === 'build') {
        if (!(await webBuildStatus(this.source, environment)).nodeReady)
          return failed(
            'Для сборки веб-интерфейса ПЛК установите Node.js 24 или новее и добавьте node в PATH.',
          );
        environment.NINJA_STATUS = '[%f/%t] ';
        environment.IDF_PY_BUILD_JOBS ||= String(availableParallelism());
      }
      const windows = process.platform === 'win32';
      if (action === 'flash') {
        if (!validPort(port) || (windows && !port.startsWith('COM')))
          return failure('Выберите локальный USB-порт ПЛК.');
        if (typeof baud !== 'number' || !Number.isInteger(baud) || baud < 115200 || baud > 2000000)
          return failure('Укажите скорость прошивки от 115200 до 2000000 бод.');
        if (binary !== undefined) {
          const result = await this.flashBinary(
            operation,
            environment,
            binary,
            port,
            baud,
            portIdentity,
          );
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
        args.push('--port', port!, '--baud', String(baud), '--yes');
        if (portIdentity) {
          // Early CLIs accepted the identity but ignored newly appearing USB fields.
          // Require a symmetric comparison before letting the CLI retry on its own.
          if (baud === 460800) {
            const cli = path.join(this.source, 'deploy/python/lib/firmware_operations.py');
            const script = await readFile(cli, 'utf8').catch(() => '');
            if (!/^FLASH_PORT_IDENTITY_VERSION[ \t]*=[ \t]*2[ \t]*$/m.test(script))
              return failed(
                'Эти исходники не поддерживают полную проверку USB перед повторной записью. Выберите 115200 бод или обновите исходники.',
              );
          }
          environment.FCPLCN_FLASH_PORT_IDENTITY = portIdentity;
        }
        const segments = await bundleSegments(this.source, environment.FCPLCN_BASE_DIST_DIR!);
        // Let the first esptool write line start progress. Older CLIs without
        // address output keep the indeterminate display and normal operation log.
        if (segments) parser = this.flashParser(operation, segments, baud!);
      }
      if (operation.cancelled) return failure('Операция прервана.', 130);

      const command = windows
        ? windowsCommand(
            windowsScript(),
            this.source,
            windowsRoot(),
            action,
            { profile, port, baud },
            environment,
          )
        : { executable: '/bin/bash', args };
      if (action === 'flash') {
        if (portIdentity || source || bundleSha256) {
          await this.verifyBundle({ source, profile, bundleSha256 });
          environment.FCPLCN_FLASH_BUNDLE_SHA256 = bundleSha256;
        }
        await this.verifyPort?.(port!, portIdentity);
      }
      if (operation.cancelled) return failure('Операция прервана.', 130);
      const outcome = await this.runCommand(operation, command, environment, parser);
      parser?.finish();
      if (operation.cancelled) return failure('Операция прервана.', 130);
      if (outcome.code === 0) {
        if (coldMarker) {
          try {
            await unlink(coldMarker);
          } catch (error) {
            if (errorCode(error) !== 'ENOENT')
              this.onOutput(`Не удалось снять отметку полной сборки: ${errorMessage(error)}\n`);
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
      if (operation.cancelled) return failure('Операция прервана.', 130);
      if (error instanceof PortSelectionError)
        return { ...failure(error.message), portInvalid: true };
      return failed(errorMessage(error));
    } finally {
      clearTimeout(operation.timer);
      if (operation.killTask) await operation.killTask;
      if (operation.cancelled && process.platform !== 'win32')
        this.signalGroup(operation, 'SIGKILL');
      this.operation = null;
      try {
        this.onState({ action, running: false });
      } finally {
        finished();
      }
    }
  }

  /** @brief Set up byte counters for the segments of the current flash attempt. */
  flashParser(operation: ActiveOperation, segments: Segment[], baud: number, retry = false) {
    return new FlashLogParser(segments, { baud, retry }, (event) => {
      if (!operation.cancelled) this.onProgress(event);
    });
  }

  /** @brief Write verified segments from a temporary directory and remove them on exit. */
  async flashBinary(
    operation: ActiveOperation,
    environment: NodeJS.ProcessEnv,
    binary: FirmwareImage,
    port: string,
    baud: number,
    portIdentity?: string,
  ): Promise<Result> {
    const segments = binarySegments(binary);
    const { binary: tools } = await flashTools(this.source, this.projectRoot);
    const executable = tools.python;
    if (!executable)
      return failure(
        `Перед записью установите инструменты ESP (${tools.missing.join(' и ')}) в FCPLCn Flasher.`,
      );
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
          '-I',
          '-u',
          '-X',
          'utf8',
          '-m',
          'esptool',
          '--chip',
          'esp32s3',
          '--port',
          port,
          '--baud',
          String(speed),
          '--before',
          'default-reset',
          '--after',
          'hard-reset',
          'write-flash',
          '--flash-mode',
          'dio',
          '--flash-size',
          '16MB',
          '--flash-freq',
          '80m',
          ...files,
        ];
        const command = { executable, args, cwd: directory };
        const parser = this.flashParser(operation, segments, speed, speed !== baud);
        parser.start();
        await this.verifyPort?.(port, portIdentity);
        if (operation.cancelled) return failure('Операция прервана.', 130);
        const { code, error } = await this.runCommand(operation, command, environment, parser);
        parser.finish();
        if (operation.cancelled) return failure('Операция прервана.', 130);
        if (code === 0) return { ok: true, code: 0 };
        // Match the CLI: retry only esptool serial/fatal errors at 460800.
        if (!error && speed === 460800 && (code === 1 || code === 2)) continue;
        const message =
          speed === baud
            ? `Не удалось записать прошивку на ${speed} бод (код ${code ?? '—'}).`
            : `Запись на 460800 и 115200 бод не удалась. Код последней попытки — ${code ?? '—'}.`;
        return failure(
          error || `${message} Проверьте доступ к порту и режим загрузки ПЛК.`,
          code ?? 1,
        );
      }
      return failure('Не удалось записать прошивку.');
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /** @brief Launch a native helper, stream its output and wait for the exit status. */
  async runCommand(
    operation: ActiveOperation,
    command: Command,
    environment: NodeJS.ProcessEnv,
    parser: Parser | null,
  ): Promise<Outcome> {
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd ?? this.source,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    operation.child = child;
    let cliErrors = '';
    for (const [name, stream] of [
      ['stdout', child.stdout],
      ['stderr', child.stderr],
    ] as const) {
      stream.setEncoding('utf8');
      stream.on('data', (data) => {
        if (name === 'stderr' && environment.FCPLCN_FLASH_PORT_IDENTITY)
          cliErrors = (cliErrors + data).slice(-4096);
        parser?.accept(data, name);
        this.onOutput(data);
      });
    }
    return new Promise<Outcome>((resolve, reject) => {
      let error: string | undefined;
      child.once('error', (reason) => {
        error = reason.message;
      });
      child.once('close', (code) => {
        if (!operation.cancelled) operation.child = null;
        if (!operation.cancelled && code !== 0 && cliErrors.includes(portChangedMessage))
          return reject(new PortSelectionError(portChangedMessage));
        if (code !== 0 && cliErrors.includes(bundleChangedMessage)) error = bundleChangedMessage;
        resolve({ code, error });
      });
    });
  }

  /** @brief Signal the POSIX process group created for the active command. */
  signalGroup(operation: ActiveOperation, signal: NodeJS.Signals) {
    const pid = operation.child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (errorCode(error) !== 'ESRCH')
        this.onOutput(`Не удалось остановить процесс: ${errorMessage(error)}\n`);
    }
  }

  /** @brief Stop the helper process and its descendants on Windows. */
  terminateWindowsTree(child: ChildProcess, pid: number) {
    const { executable, args } = windowsTaskkillCommand(pid);
    return new Promise<boolean>((resolve) => {
      const killer = spawn(executable, args, { stdio: 'ignore', windowsHide: true });
      killer.once('error', () => resolve(false));
      killer.once('close', (code) => resolve(code === 0));
    }).then((successful) => {
      if (!successful && child.exitCode === null && child.signalCode === null) {
        this.onOutput(
          'Не удалось завершить дерево процессов Windows. Останавливаю основной процесс.\n',
        );
        child.kill();
      }
    });
  }

  /** @brief Request cancellation and wait for the operation to release its resources. */
  stop() {
    const operation = this.operation;
    if (!operation) return Promise.resolve();
    if (operation.action === 'clean') return operation.done;
    if (!operation.cancelled) {
      operation.cancelled = true;
      if (operation.child?.pid) {
        if (process.platform === 'win32') {
          operation.killTask = this.terminateWindowsTree(operation.child, operation.child.pid);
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

export { FirmwareService };
