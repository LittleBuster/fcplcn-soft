/**
 * @file update-install.test.cts
 * @brief Platform package validation and detached updater handoff tests.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { execFileSync, spawn }: typeof import('node:child_process') = require('node:child_process');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const test: typeof import('node:test') = require('node:test');
const {
  prepareUpdateInstall,
  targetPath,
  helperEnvironment,
  checkAppImage,
  checkMacExecutable,
}: typeof import('../src/update-install.cjs') = require('../.build/src/update-install.cjs');

/** @brief Allocate a per-test directory with automatic cleanup. */
async function temporary(t: import('node:test').TestContext, prefix = 'fcplcn-install-test-') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

const posixOnly = {
  skip: process.platform === 'win32' && 'Exercises the native POSIX installation helper.',
};

test('installer resolves only supported portable and bundle launch locations', () => {
  assert.equal(
    targetPath('win32', 'C:\\Temp\\extract\\FCPLCn Flasher.exe', {
      PORTABLE_EXECUTABLE_FILE: 'D:\\Programs\\My Flasher.exe',
      PORTABLE_EXECUTABLE_DIR: 'D:\\Programs',
    }),
    'D:\\Programs\\My Flasher.exe',
  );
  assert.throws(
    () => targetPath('win32', 'C:\\Flasher.exe', { PORTABLE_EXECUTABLE_FILE: 'C:\\Flasher.exe' }),
    /переносной/,
  );
  assert.throws(
    () => targetPath('win32', 'C:\\Temp\\app.exe', { PORTABLE_EXECUTABLE_FILE: 'relative.exe' }),
    /переносной/,
  );
  assert.equal(
    targetPath('linux', '/tmp/.mount_app/fcplcn-flasher', {
      APPDIR: '/tmp/.mount_app',
      APPIMAGE: '/home/user/Flasher.AppImage',
    }),
    '/home/user/Flasher.AppImage',
  );
  assert.throws(
    () =>
      targetPath('linux', '/tmp/unrelated/fcplcn-flasher', {
        APPDIR: '/tmp/.mount_app',
        APPIMAGE: '/home/other.AppImage',
      }),
    /AppImage/,
  );
  assert.equal(
    targetPath('darwin', '/Applications/FCPLCn Flasher.app/Contents/MacOS/FCPLCn Flasher', {}),
    '/Applications/FCPLCn Flasher.app',
  );
  assert.throws(() => targetPath('darwin', '/usr/bin/electron', {}), /установленное/);
});

test(
  'relaunch environment cannot reference the former portable runtime or mount',
  posixOnly,
  () => {
    const environment = helperEnvironment({
      APPDIR: '/tmp/.mount_app',
      APPIMAGE: '/home/app.AppImage',
      APPIMAGE_EXTRACT_AND_RUN: '1',
      APPIMAGE_NO_CLEANUP: '1',
      PORTABLE_EXECUTABLE_FILE: 'old.exe',
      ELECTRON_RUN_AS_NODE: '1',
      PATH: '/tmp/.mount_app/usr/bin:/usr/bin:/bin',
      LD_LIBRARY_PATH: '/tmp/.mount_app/usr/lib',
      GSETTINGS_SCHEMA_DIR: '/usr/share/glib',
      FCPLCN_UPDATE_RELAUNCH_READY: 'stale',
      KEEP: 'value',
    });
    assert.deepEqual(environment, {
      PATH: '/usr/bin:/bin',
      GSETTINGS_SCHEMA_DIR: '/usr/share/glib',
      KEEP: 'value',
    });
  },
);

test('macOS checks the Mach-O executable type and CPU without developer tools', async (t) => {
  const file = path.join(await temporary(t), 'FCPLCn Flasher');
  const data = Buffer.alloc(32);
  data.writeUInt32LE(0xfeedfacf, 0);
  data.writeUInt32LE(0x01000007, 4);
  data.writeUInt32LE(2, 12);
  await fs.writeFile(file, data);
  await checkMacExecutable(file, 'x64');
  await assert.rejects(checkMacExecutable(file, 'arm64'), /архитектуре/);
  data.writeUInt32LE(0x0100000c, 4);
  await fs.writeFile(file, data);
  await checkMacExecutable(file, 'arm64');
  await assert.rejects(checkMacExecutable(file, 'x64'), /архитектуре/);
  data.writeUInt32LE(6, 12);
  await fs.writeFile(file, data);
  await assert.rejects(checkMacExecutable(file, 'arm64'), /архитектуре/);
});

test(
  'macOS stages the signed Flasher app from a DMG and rejects a different release version',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = await temporary(t);
    const contents = path.join(root, 'disk');
    const app = 'FCPLCn Flasher.app';
    const bundle = path.join(contents, app);
    const binary = path.join('Contents', 'MacOS', 'FCPLCn Flasher');
    const plist = path.join(bundle, 'Contents', 'Info.plist');
    const file = path.join(root, 'Flasher.dmg');
    await fs.mkdir(path.dirname(path.join(bundle, binary)), { recursive: true });
    await fs.writeFile(
      plist,
      JSON.stringify({
        CFBundleExecutable: 'FCPLCn Flasher',
        CFBundleIdentifier: 'net.fcplcn.flasher',
        CFBundlePackageType: 'APPL',
        CFBundleShortVersionString: '0.2.6',
      }),
    );
    execFileSync('/usr/bin/plutil', ['-convert', 'xml1', plist]);
    execFileSync(
      '/usr/bin/clang',
      [
        '-arch',
        process.arch === 'arm64' ? 'arm64' : 'x86_64',
        '-x',
        'c',
        '-',
        '-o',
        path.join(bundle, binary),
      ],
      { input: 'int main(void) { return 0; }' },
    );
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle], { stdio: 'pipe' });
    await fs.symlink('/Applications', path.join(contents, 'Applications'));
    execFileSync('/usr/bin/hdiutil', [
      'create',
      '-quiet',
      '-format',
      'UDZO',
      '-fs',
      'HFS+',
      '-srcfolder',
      contents,
      file,
    ]);
    const installed = path.join(root, app);
    await fs.rename(bundle, installed);
    const execPath = path.join(installed, binary);
    await assert.rejects(
      prepareUpdateInstall({ file, execPath, version: '0.2.7' }),
      /Версия пакета/,
    );
    const plan = await prepareUpdateInstall({ file, execPath, version: '0.2.6' });
    try {
      const staging = (await fs.readdir(root)).find((name) => name.startsWith('.fcplcn-update-'));
      assert.ok(staging);
      assert.deepEqual(await fs.readdir(path.join(root, staging)), [app]);
      assert.deepEqual(
        await fs.readFile(path.join(root, staging, app, binary)),
        await fs.readFile(execPath),
      );
    } finally {
      await plan.cleanup();
    }
    assert.equal(
      (await fs.readdir(root)).some((name) => name.startsWith('.fcplcn-update-')),
      false,
    );
  },
);

/** @brief Generate a small executable image for platform validation tests. */
function image(arch: number, marker: string) {
  const data = Buffer.alloc(80);
  data.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  data.set([0x41, 0x49, 2], 8);
  data.writeUInt16LE(arch, 18);
  data.write(marker, 64);
  return data;
}

test(
  'AppImage preparation stages beside the installed file, preserves executable mode and does not replace before quit',
  posixOnly,
  async (t) => {
    const fixture = await temporary(t);
    const workspace = await temporary(t, 'fcplcn-update-');
    const appDir = path.join(fixture, 'mount');
    await fs.mkdir(appDir);
    const target = path.join(fixture, 'Flasher.AppImage');
    const file = path.join(workspace, 'new.AppImage');
    await fs.writeFile(target, image(62, 'old'), { mode: 0o751 });
    await fs.chmod(target, 0o751);
    await fs.writeFile(file, image(62, 'new'));
    const plan = await prepareUpdateInstall({
      file,
      version: '0.2.3',
      platform: 'linux',
      arch: 'x64',
      execPath: path.join(appDir, 'fcplcn-flasher'),
      environment: { APPDIR: appDir, APPIMAGE: target },
      workDirectory: workspace,
    });
    assert.equal(plan.target, await fs.realpath(target));
    const staged = (await fs.readdir(fixture)).find((name) => name.startsWith('.fcplcn-update-'));
    assert.ok(staged);
    const replacement = path.join(fixture, staged, 'next.AppImage');
    assert.deepEqual(await fs.readFile(replacement), image(62, 'new'));
    assert.equal((await fs.stat(replacement)).mode & 0o777, 0o751);
    assert.deepEqual(await fs.readFile(target), image(62, 'old'));
    await plan.cleanup();
    await assert.rejects(fs.stat(replacement), { code: 'ENOENT' });
    assert.deepEqual(await fs.readFile(target), image(62, 'old'));
  },
);

test(
  'AppImage preparation rejects invalid architecture and symlink targets without replacing files',
  posixOnly,
  async (t) => {
    const fixture = await temporary(t);
    const workspace = await temporary(t, 'fcplcn-update-');
    const file = path.join(workspace, 'new.AppImage');
    const target = path.join(fixture, 'Flasher.AppImage');
    const other = path.join(fixture, 'actual.AppImage');
    const appDir = path.join(fixture, 'mount');
    await fs.mkdir(appDir);
    await fs.writeFile(file, image(183, 'new'));
    await fs.writeFile(other, image(62, 'old'));
    await fs.symlink(other, target);
    await assert.rejects(checkAppImage(file, 'x64'), /архитектуре/);
    await assert.rejects(
      prepareUpdateInstall({
        file,
        version: '0.2.3',
        platform: 'linux',
        arch: 'x64',
        execPath: path.join(appDir, 'fcplcn-flasher'),
        environment: { APPDIR: appDir, APPIMAGE: target },
        workDirectory: workspace,
      }),
      /недопустимо/,
    );
    assert.deepEqual(await fs.readFile(other), image(62, 'old'));
    assert.ok((await fs.lstat(target)).isSymbolicLink());
  },
);

/** @brief Wait for a detached installer to signal progress through its marker file. */
async function waitFile(file: string) {
  for (let count = 0; count < 100; count++) {
    try {
      await fs.access(file);
      return;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    await delay(50);
  }
  throw new Error(`Missing startup marker ${file}`);
}

for (const rollback of [false, true]) {
  test(
    `detached POSIX installer ${rollback ? 'restores the previous application after failed launch' : 'waits for exit and startup acknowledgement before deleting backup'}`,
    { ...posixOnly, timeout: 20000 },
    async (t) => {
      const fixture = await temporary(t);
      const workspace = await temporary(t, 'fcplcn-update-');
      const staging = await fs.mkdtemp(path.join(fixture, '.fcplcn-update-'));
      const platform = process.platform === 'darwin' ? 'darwin' : 'linux';
      const target = path.join(fixture, platform === 'darwin' ? 'Flasher.app' : 'Flasher.AppImage');
      const replacement = path.join(staging, platform === 'darwin' ? 'Next.app' : 'Next.AppImage');
      const backup = path.join(staging, 'previous');
      const executable = (entry: string) =>
        platform === 'darwin' ? path.join(entry, 'Contents', 'MacOS', 'FCPLCn Flasher') : entry;
      await fs.mkdir(path.dirname(executable(target)), { recursive: true });
      await fs.mkdir(path.dirname(executable(replacement)), { recursive: true });
      const old =
        '#!/bin/sh\nprintf "%s" "$FCPLCN_UPDATE_ERROR" > "$FCPLCN_TEST_RESTORED"\nsleep 4\n';
      const updated = rollback
        ? '#!/bin/sh\nexit 42\n'
        : '#!/bin/sh\n: > "$FCPLCN_UPDATE_RELAUNCH_READY"\n';
      await fs.writeFile(executable(target), old, { mode: 0o700 });
      await fs.writeFile(executable(replacement), updated, { mode: 0o700 });
      const { dev, ino } = await fs.lstat(target, { bigint: true });
      const running = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
      t.after(() => running.kill());
      const marker = path.join(fixture, 'restored');
      const helper = spawn(
        '/bin/sh',
        [
          path.resolve(__dirname, '../src/update/install.sh'),
          platform,
          String(running.pid),
          target,
          replacement,
          backup,
          staging,
          workspace,
          `${dev}:${ino}`,
          'normal',
        ],
        {
          cwd: workspace,
          stdio: 'ignore',
          env: { ...process.env, FCPLCN_TEST_RESTORED: marker },
        },
      );
      const finished = new Promise((resolve) => helper.once('close', resolve));
      t.after(() => helper.kill());
      await waitFile(path.join(workspace, 'helper-ready'));
      assert.equal(await fs.readFile(executable(target), 'utf8'), old);
      running.kill();
      const code = await finished;
      assert.equal(code, rollback ? 1 : 0);
      assert.equal(await fs.readFile(executable(target), 'utf8'), rollback ? old : updated);
      await assert.rejects(fs.stat(staging), { code: 'ENOENT' });
      if (rollback) {
        assert.match(await fs.readFile(marker, 'utf8'), /Предыдущая версия восстановлена/);
        assert.match(
          await fs.readFile(path.join(workspace, 'install-error.txt'), 'utf8'),
          /code 42/,
        );
      } else await assert.rejects(fs.stat(workspace), { code: 'ENOENT' });
    },
  );
}
