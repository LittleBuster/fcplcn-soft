/**
 * @file install.cts
 * @brief Verification and staging of native Home updates.
 */
'use strict';

// Based on the FCPLCn Flasher updater. Home has its own tags, assets and installation targets.

const { execFile, spawn }: typeof import('node:child_process') = require('node:child_process');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
// Electron treats app.asar as a directory. Inspect and remove staged bundles
// as ordinary files, but keep the virtual filesystem for our embedded helper.
const disk: typeof fs = process.versions.electron ? require('original-fs').promises : fs;
const { constants }: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { promisify }: typeof import('node:util') = require('node:util');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');

const execute = promisify(execFile);
const {
  product,
  bundleIdentifier,
  executable: linuxBinary,
  workspacePrefix,
} = require('./identity.cts');

// Mach-O CPU_TYPE_X86_64 and CPU_TYPE_ARM64 for our single-architecture bundles.
const macArchitectures = { x64: 0x01000007, arm64: 0x0100000c };

/** @brief Check that a path stays inside its expected root. */
function within(root: string, file: string, dialect = path) {
  const relative = dialect.relative(root, file);
  return (
    !dialect.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${dialect.sep}`)
  );
}

/** @brief Resolve the installed application path on this platform. */
function targetPath(platform: string, execPath: string, environment: NodeJS.ProcessEnv) {
  const dialect = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const portable = environment.PORTABLE_EXECUTABLE_FILE;
    if (
      !portable ||
      !dialect.isAbsolute(portable) ||
      !/\.exe$/i.test(portable) ||
      !dialect.relative(portable, execPath) ||
      (environment.PORTABLE_EXECUTABLE_DIR &&
        dialect.relative(dialect.dirname(portable), environment.PORTABLE_EXECUTABLE_DIR))
    )
      throw new Error(`Запустите переносной ${product} EXE для установки обновления.`);
    return dialect.normalize(portable);
  }
  if (platform === 'linux') {
    const image = environment.APPIMAGE;
    const appDir = environment.APPDIR;
    if (
      !image ||
      !dialect.isAbsolute(image) ||
      !appDir ||
      !dialect.isAbsolute(appDir) ||
      !within(appDir, execPath, dialect) ||
      within(appDir, image, dialect) ||
      dialect.basename(execPath) !== linuxBinary
    )
      throw new Error(`Запустите ${product} из AppImage для установки обновления.`);
    return dialect.normalize(image);
  }
  if (platform === 'darwin') {
    const executableDirectory = dialect.dirname(execPath);
    const contents = dialect.dirname(executableDirectory);
    const bundle = dialect.dirname(contents);
    if (
      !dialect.isAbsolute(bundle) ||
      dialect.basename(executableDirectory) !== 'MacOS' ||
      dialect.basename(contents) !== 'Contents' ||
      !bundle.endsWith('.app')
    )
      throw new Error(`Запустите установленное приложение ${product}.app для обновления.`);
    return bundle;
  }
  throw new Error('Эта платформа не поддерживает автоматическое обновление.');
}

/** @brief Prepare environment values for the update helper. */
function helperEnvironment(environment: NodeJS.ProcessEnv) {
  const result = { ...environment };
  const appDir = environment.APPDIR;
  if (appDir && path.isAbsolute(appDir)) {
    // Libraries inside the old AppImage mount vanish as soon as it exits.
    for (const key of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
      if (result[key]) {
        result[key] = result[key]
          .split(path.delimiter)
          .filter((entry) => entry && !within(appDir, entry))
          .join(path.delimiter);
        if (!result[key]) delete result[key];
      }
    }
  }
  for (const key of [
    'APPIMAGE',
    'APPDIR',
    'APPIMAGE_EXTRACT_AND_RUN',
    'APPIMAGE_SILENT_INSTALL',
    'APPIMAGE_EXIT_AFTER_INSTALL',
    'ARGV0',
    'OWD',
    'PORTABLE_EXECUTABLE_FILE',
    'PORTABLE_EXECUTABLE_DIR',
    'PORTABLE_EXECUTABLE_APP_FILENAME',
    'ELECTRON_RUN_AS_NODE',
    'FCPLCN_HOME_UPDATE_RELAUNCH_READY',
    'FCPLCN_HOME_UPDATE_ERROR',
    'FCPLCN_HOME_UPDATE_VERSION',
    'FCPLCN_HOME_UPDATE_PRODUCT',
  ])
    delete result[key];
  for (const key of Object.keys(result)) if (key.startsWith('APPIMAGE_')) delete result[key];
  return result;
}

/** @brief Validate the file before inspecting its contents. */
async function regularFile(file: string) {
  const entry = await fs.lstat(file, { bigint: true });
  if (!entry.isFile() || entry.size === 0n)
    throw new Error(`Недопустимый файл обновления: ${file}`);
  return entry;
}

/** @brief Read the executable header for architecture checks. */
async function header(file: string, bytes: number) {
  const handle = await fs.open(file, 'r');
  try {
    const data = Buffer.alloc(bytes);
    if ((await handle.read(data, 0, bytes, 0)).bytesRead !== bytes)
      throw new Error(`Неполный файл обновления: ${file}`);
    return data;
  } finally {
    await handle.close();
  }
}

/** @brief Validate the AppImage signature and CPU type. */
async function checkAppImage(file: string, arch: string) {
  await regularFile(file);
  const data = await header(file, 64);
  const expected = arch === 'x64' ? 62 : null;
  if (
    !expected ||
    !data.subarray(0, 6).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1])) ||
    !data.subarray(8, 11).equals(Buffer.from([0x41, 0x49, 2])) ||
    data.readUInt16LE(18) !== expected
  )
    throw new Error('Файл AppImage не соответствует архитектуре компьютера.');
}

/** @brief Run the Windows update script through PowerShell. */
function powershell(environment: NodeJS.ProcessEnv) {
  const system = environment.SystemRoot || 'C:\\Windows';
  return path.win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
const psOptions = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

/** @brief Read the packaged executable identity on Windows. */
async function windowsMetadata(file: string, environment: NodeJS.ProcessEnv) {
  await regularFile(file);
  const data = await header(file, 64);
  if (data.toString('ascii', 0, 2) !== 'MZ') throw new Error('Некорректный EXE обновления.');
  // The NSIS portable outer executable is 32-bit even when its Electron
  // payload is x64. Windows reads the actual PE version resource for identity.
  const command =
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); ' +
    '$v = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:FCPLCN_HOME_UPDATE_METADATA_FILE); ' +
    '@{product=$v.ProductName;version=$v.ProductVersion} | ConvertTo-Json -Compress';
  const { stdout } = await execute(powershell(environment), [...psOptions, '-Command', command], {
    env: { ...environment, FCPLCN_HOME_UPDATE_METADATA_FILE: file },
    windowsHide: true,
    timeout: 30000,
  });
  const info = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  if (info.product !== product || typeof info.version !== 'string' || !info.version)
    throw new Error(`EXE не принадлежит ${product}.`);
  return info;
}

/** @brief Validate the architecture of the macOS binary. */
async function checkMacExecutable(file: string, arch: string) {
  // Read mach_header_64 directly. Apple's lipo requires developer tools and can
  // fail under Rosetta even when the downloaded package is valid.
  const data = await header(file, 32);
  if (
    data.readUInt32LE(0) !== 0xfeedfacf || // MH_MAGIC_64
    data.readUInt32LE(4) !== macArchitectures[arch as keyof typeof macArchitectures] ||
    data.readUInt32LE(12) !== 2 // MH_EXECUTE
  )
    throw new Error('Пакет macOS не соответствует архитектуре компьютера.');
}

/** @brief Verify the identity and executable of an application bundle. */
async function macBundle(bundle: string, arch: string) {
  if (!(await fs.lstat(bundle)).isDirectory())
    throw new Error('Некорректный пакет приложения macOS.');
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  await regularFile(plist);
  const { stdout } = await execute(
    '/usr/bin/plutil',
    ['-convert', 'json', '-o', '-', '--', plist],
    { timeout: 30000 },
  );
  const info = JSON.parse(stdout);
  if (info.CFBundleIdentifier !== bundleIdentifier || info.CFBundleExecutable !== product)
    throw new Error(`Пакет macOS не принадлежит ${product}.`);
  const executable = path.join(bundle, 'Contents', 'MacOS', info.CFBundleExecutable);
  await regularFile(executable);
  await fs.access(executable, constants.X_OK);
  await checkMacExecutable(executable, arch);
  return { executable, version: info.CFBundleShortVersionString };
}

/** @brief Check links inside a staged application bundle. */
async function validateLinks(root: string, directory = root): Promise<void> {
  for (const entry of await disk.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      if (
        !within(root, path.resolve(directory, await fs.readlink(file))) ||
        !within(root, await fs.realpath(file))
      )
        throw new Error('Пакет macOS содержит ссылку за пределы приложения.');
    } else if (entry.isDirectory()) await validateLinks(root, file);
  }
}

/** @brief Mount the disk image and stage the verified Home application. */
async function stageMacDmg(file: string, destination: string, version: string, arch: string) {
  // Keep the mount outside both trees that the updater may recursively remove.
  const volume = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'fcplcn-home-dmg-'));
  const original = await fs.lstat(volume);
  const source = path.join(volume, `${product}.app`);
  const bundle = path.join(destination, `${product}.app`);
  try {
    await execute(
      '/usr/bin/hdiutil',
      ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', volume, file],
      { timeout: 120000 },
    );
    // Copy only the expected app. The Applications shortcut belongs to the DMG.
    if (!(await fs.lstat(source)).isDirectory())
      throw new Error('Некорректный пакет приложения macOS.');
    await validateLinks(source);
    await execute('/usr/bin/ditto', [source, bundle], { timeout: 300000 });
  } finally {
    // A detach can report a late error after macOS already unmounted the image.
    // Retry only while the temporary path is still a separate filesystem.
    const mounted = async () => {
      try {
        return (await fs.lstat(volume)).dev !== original.dev;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    };
    for (const flags of [[], ['-force']]) {
      if (!(await mounted())) break;
      try {
        await execute('/usr/bin/hdiutil', ['detach', ...flags, volume], { timeout: 30000 });
        break;
      } catch (error) {
        if (flags.length && (await mounted())) throw error;
      }
    }
    await fs.rmdir(volume).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  await validateLinks(bundle);
  const { version: actualVersion } = await macBundle(bundle, arch);
  if (actualVersion !== version)
    throw new Error('Версия пакета macOS не совпадает с версией обновления.');
  await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], {
    timeout: 120000,
  });
  return bundle;
}

/** @brief Wait for the native helper to acknowledge the update. */
async function waitReady(child: import('node:child_process').ChildProcess, ready: string) {
  let error;
  let closed = false;
  child.once('error', (reason) => {
    error = reason;
  });
  child.once('close', () => {
    closed = true;
  });
  for (let count = 0; count < 200; count++) {
    if (error || closed) throw error || new Error('Помощник обновления завершился до запуска.');
    try {
      if ((await fs.lstat(ready)).isFile()) return;
    } catch (reason) {
      if ((reason as NodeJS.ErrnoException).code !== 'ENOENT') throw reason;
    }
    await delay(50);
  }
  throw new Error('Помощник обновления не подтвердил готовность.');
}

/** @brief Validate and stage the downloaded package before restart. */
async function prepareUpdateInstall({
  file,
  version,
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  environment = process.env,
  pid = process.pid,
  workDirectory,
}: {
  file: string;
  version: string;
  platform?: string;
  arch?: string;
  execPath?: string;
  environment?: NodeJS.ProcessEnv;
  pid?: number;
  workDirectory?: string;
}) {
  if (
    typeof version !== 'string' ||
    !/^[1-9]\d*\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
    !Number.isSafeInteger(pid) ||
    pid <= 0
  )
    throw new Error('Некорректные данные обновления.');
  if (platform === 'darwin' ? !Object.hasOwn(macArchitectures, arch) : arch !== 'x64')
    throw new Error('Эта архитектура не поддерживает автоматическое обновление.');
  await regularFile(file);
  const selected = targetPath(platform, execPath, environment);
  const target = path.join(await fs.realpath(path.dirname(selected)), path.basename(selected));
  const current = await fs.lstat(target, { bigint: true });
  const isMac = platform === 'darwin';
  if (isMac ? !current.isDirectory() : !current.isFile())
    throw new Error(`Место установки ${product} недопустимо.`);
  let identity = `${current.dev}:${current.ino}`;
  let replacement;
  let stagingDirectory: string | undefined;
  let launched = false;
  let launchAttempted = false;
  const env = helperEnvironment(environment);
  env.FCPLCN_HOME_UPDATE_PRODUCT = product;
  env.FCPLCN_HOME_UPDATE_VERSION = version;
  let workspace: string | undefined;
  try {
    if (workDirectory) {
      if (
        !path.isAbsolute(workDirectory) ||
        !path.basename(workDirectory).startsWith(workspacePrefix) ||
        !(await fs.lstat(workDirectory)).isDirectory()
      )
        throw new Error('Недопустимый временный каталог обновления.');
      workspace = await fs.realpath(workDirectory);
    } else workspace = await fs.mkdtemp(path.join(tmpdir(), workspacePrefix));
    const privateDir = await fs.lstat(workspace);
    if (platform !== 'win32' && (privateDir.uid !== process.getuid!() || privateDir.mode & 0o077))
      throw new Error('Временный каталог обновления доступен другим пользователям.');
    if (
      within(path.dirname(execPath), workspace) ||
      (isMac && within(target, workspace)) ||
      (environment.APPDIR && within(environment.APPDIR, workspace))
    )
      throw new Error('Временный каталог находится внутри работающего приложения.');
    try {
      stagingDirectory = await fs.mkdtemp(path.join(path.dirname(target), '.fcplcn-home-update-'));
    } catch {
      throw new Error(
        isMac
          ? `Нет доступа к папке приложения. Скопируйте ${product}.app в «Программы» или ~/Applications и запустите оттуда.`
          : `Нет доступа к папке приложения. Переместите ${product} в доступный для записи каталог.`,
      );
    }
    if (isMac) {
      const installed = await macBundle(target, arch);
      if ((await fs.realpath(installed.executable)) !== (await fs.realpath(execPath)))
        throw new Error('Пакет обновляется только по пути запущенного приложения.');
      replacement = await stageMacDmg(file, stagingDirectory, version, arch);
    } else {
      if (platform === 'win32') {
        const installed = await windowsMetadata(target, env);
        const downloaded = await windowsMetadata(file, env);
        if (downloaded.version !== version)
          throw new Error('Версия EXE не совпадает с версией обновления.');
        identity = `${current.size}:${installed.version}`;
      } else {
        await checkAppImage(target, arch);
        await checkAppImage(file, arch);
      }
      replacement = path.join(
        stagingDirectory,
        platform === 'win32' ? 'next.exe' : 'next.AppImage',
      );
      await fs.copyFile(file, replacement, constants.COPYFILE_EXCL);
      if (platform !== 'win32') await fs.chmod(replacement, Number(current.mode & 0o777n));
    }
    const helper = path.join(workspace, platform === 'win32' ? 'install.ps1' : 'install.sh');
    await fs.writeFile(
      helper,
      await fs.readFile(path.join(__dirname, '..', 'updates', path.basename(helper))),
      {
        mode: 0o700,
        flag: 'wx',
      },
    );
    const ready = path.join(workspace, 'helper-ready');
    const backup = path.join(stagingDirectory, 'previous');
    const args = [String(pid), target, replacement, backup, stagingDirectory, workspace, identity];
    // Retain extraction mode as a fresh launcher argument, not the environment
    // and mount directory inherited from the old AppImage process.
    const extracted =
      platform === 'linux' &&
      (['1', 'true'].includes(environment.APPIMAGE_EXTRACT_AND_RUN ?? '') ||
        /^appimage_extracted/i.test(path.basename(environment.APPDIR || '')));
    const command =
      platform === 'win32'
        ? {
            executable: powershell(environment),
            args: [
              ...psOptions,
              '-File',
              helper,
              '-ProcessId',
              args[0],
              '-Target',
              args[1],
              '-Replacement',
              args[2],
              '-Backup',
              args[3],
              '-StagingDirectory',
              args[4],
              '-Workspace',
              args[5],
              '-Identity',
              args[6],
            ],
          }
        : {
            executable: '/bin/sh',
            args: [helper, platform, ...args, extracted ? 'extract' : 'normal'],
          };
    return {
      target,
      async launch() {
        if (launchAttempted) throw new Error('Помощник обновления уже запускался.');
        launchAttempted = true;
        const child = spawn(command.executable, command.args, {
          cwd: workspace,
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        try {
          await waitReady(child, ready);
          launched = true;
          child.unref();
        } catch (error) {
          child.kill();
          throw error;
        }
      },
      async cleanup() {
        if (launched) return;
        await disk.rm(stagingDirectory!, { recursive: true, force: true });
        await fs.rm(workspace!, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (stagingDirectory) await disk.rm(stagingDirectory!, { recursive: true, force: true });
    if (workspace && !workDirectory) await fs.rm(workspace!, { recursive: true, force: true });
    throw error;
  }
}

const installApi = {
  prepareUpdateInstall,
  targetPath,
  helperEnvironment,
  checkAppImage,
  checkMacExecutable,
};

module.exports = installApi;
export type Api = typeof installApi;
