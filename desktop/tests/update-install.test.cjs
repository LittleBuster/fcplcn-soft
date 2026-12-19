'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const {
  prepareUpdateInstall,
  targetPath,
  helperEnvironment,
  checkAppImage,
} = require('../updates/install.cjs');

async function temporary(t, prefix = 'fcplcn-install-test-') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

const posixOnly = {
  skip: process.platform === 'win32' && 'Exercises the native POSIX installation helper.',
};

test('installer resolves only supported portable and bundle launch locations', () => {
  assert.equal(
    targetPath('win32', 'C:\\Temp\\extract\\FCPLCn Home.exe', {
      PORTABLE_EXECUTABLE_FILE: 'D:\\Programs\\My Home.exe',
      PORTABLE_EXECUTABLE_DIR: 'D:\\Programs',
    }),
    'D:\\Programs\\My Home.exe',
  );
  assert.throws(
    () => targetPath('win32', 'C:\\Home.exe', { PORTABLE_EXECUTABLE_FILE: 'C:\\Home.exe' }),
    /переносной/,
  );
  assert.throws(
    () => targetPath('win32', 'C:\\Temp\\app.exe', { PORTABLE_EXECUTABLE_FILE: 'relative.exe' }),
    /переносной/,
  );
  assert.equal(
    targetPath('linux', '/tmp/.mount_app/fcplcn-home', {
      APPDIR: '/tmp/.mount_app',
      APPIMAGE: '/home/user/Home.AppImage',
    }),
    '/home/user/Home.AppImage',
  );
  assert.throws(
    () =>
      targetPath('linux', '/tmp/unrelated/fcplcn-home', {
        APPDIR: '/tmp/.mount_app',
        APPIMAGE: '/home/other.AppImage',
      }),
    /AppImage/,
  );
  assert.equal(
    targetPath('darwin', '/Applications/FCPLCn Home.app/Contents/MacOS/FCPLCn Home', {}),
    '/Applications/FCPLCn Home.app',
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
      FCPLCN_HOME_UPDATE_RELAUNCH_READY: 'stale',
      KEEP: 'value',
    });
    assert.deepEqual(environment, {
      PATH: '/usr/bin:/bin',
      GSETTINGS_SCHEMA_DIR: '/usr/share/glib',
      KEEP: 'value',
    });
  },
);

// Under Rosetta, xcrun may only have ARM libraries. Intel Macs reject arch -arm64.
const underRosetta =
  process.platform === 'darwin' &&
  process.arch === 'x64' &&
  execFileSync('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated']).toString().trim() === '1';

// Tiny ad hoc signed bundles exercise the real Mach-O and signature checks on
// either kind of Mac. None of the test executables or installers are launched.
async function macFixture(root, cpu, version, id = 'net.fcplcn.home') {
  const bundle = path.join(root, 'FCPLCn Home.app');
  const executable = path.join(bundle, 'Contents', 'MacOS', 'FCPLCn Home');
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(
    plist,
    JSON.stringify({
      CFBundleExecutable: 'FCPLCn Home',
      CFBundleIdentifier: id,
      CFBundlePackageType: 'APPL',
      CFBundleShortVersionString: version,
    }),
  );
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', plist]);
  const [compiler, ...prefix] = underRosetta
    ? ['/usr/bin/arch', '-arm64', '/usr/bin/clang']
    : ['/usr/bin/clang'];
  execFileSync(compiler, [...prefix, '-arch', cpu, '-x', 'c', '-', '-o', executable], {
    input: 'int main(void) { return 0; }',
  });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle], { stdio: 'pipe' });
  return { bundle, executable };
}

for (const [arch, cpu, other] of [
  ['x64', 'x86_64', 'arm64'],
  ['arm64', 'arm64', 'x86_64'],
]) {
  test(
    `macOS ${arch} stages a signed ${cpu} update and rejects the wrong architecture or bundle ID`,
    { skip: process.platform !== 'darwin' },
    async (t) => {
      const fixture = await temporary(t);
      const target = await macFixture(path.join(fixture, 'before'), cpu, '1.0.0');
      const before = await fs.readFile(target.executable);
      const stage = async (label, candidateCpu, id) => {
        const next = await macFixture(path.join(fixture, label), candidateCpu, '1.0.1', id);
        const file = path.join(fixture, label + '.zip');
        execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', next.bundle, file]);
        return prepareUpdateInstall({
          platform: 'darwin',
          arch,
          execPath: target.executable,
          file,
          version: '1.0.1',
        });
      };
      await assert.rejects(stage('wrong-cpu', other), /архитектуре/);
      await assert.rejects(stage('wrong-id', cpu, 'net.fcplcn.flasher'), /не принадлежит/);
      const plan = await stage('compatible', cpu);
      try {
        assert.equal(plan.target, await fs.realpath(target.bundle));
        assert.deepEqual(await fs.readFile(target.executable), before);
      } finally {
        await plan.cleanup();
      }
      assert.deepEqual(await fs.readdir(path.dirname(target.bundle)), ['FCPLCn Home.app']);
    },
  );
}

function image(arch, marker) {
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
    const workspace = await temporary(t, 'fcplcn-home-update-');
    const appDir = path.join(fixture, 'mount');
    await fs.mkdir(appDir);
    const target = path.join(fixture, 'Home.AppImage');
    const file = path.join(workspace, 'new.AppImage');
    await fs.writeFile(target, image(62, 'old'), { mode: 0o751 });
    await fs.chmod(target, 0o751);
    await fs.writeFile(file, image(62, 'new'));
    const plan = await prepareUpdateInstall({
      file,
      version: '1.2.3',
      platform: 'linux',
      arch: 'x64',
      execPath: path.join(appDir, 'fcplcn-home'),
      environment: { APPDIR: appDir, APPIMAGE: target },
      workDirectory: workspace,
    });
    assert.equal(plan.target, await fs.realpath(target));
    const staged = (await fs.readdir(fixture)).find((name) =>
      name.startsWith('.fcplcn-home-update-'),
    );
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
    const workspace = await temporary(t, 'fcplcn-home-update-');
    const file = path.join(workspace, 'new.AppImage');
    const target = path.join(fixture, 'Home.AppImage');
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
        version: '1.2.3',
        platform: 'linux',
        arch: 'x64',
        execPath: path.join(appDir, 'fcplcn-home'),
        environment: { APPDIR: appDir, APPIMAGE: target },
        workDirectory: workspace,
      }),
      /недопустимо/,
    );
    assert.deepEqual(await fs.readFile(other), image(62, 'old'));
    assert.ok((await fs.lstat(target)).isSymbolicLink());
  },
);

async function waitFile(file) {
  for (let count = 0; count < 100; count++) {
    try {
      await fs.access(file);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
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
      const workspace = await temporary(t, 'fcplcn-home-update-');
      const staging = await fs.mkdtemp(path.join(fixture, '.fcplcn-home-update-'));
      const platform = process.platform === 'darwin' ? 'darwin' : 'linux';
      const target = path.join(fixture, platform === 'darwin' ? 'Home.app' : 'Home.AppImage');
      const replacement = path.join(staging, platform === 'darwin' ? 'Next.app' : 'Next.AppImage');
      const backup = path.join(staging, 'previous');
      const executable = (entry) =>
        platform === 'darwin' ? path.join(entry, 'Contents', 'MacOS', 'FCPLCn Home') : entry;
      await fs.mkdir(path.dirname(executable(target)), { recursive: true });
      await fs.mkdir(path.dirname(executable(replacement)), { recursive: true });
      const old =
        '#!/bin/sh\nprintf "%s" "$FCPLCN_HOME_UPDATE_ERROR" > "$FCPLCN_TEST_RESTORED"\nsleep 4\n';
      const updated = rollback
        ? '#!/bin/sh\nexit 42\n'
        : '#!/bin/sh\n: > "$FCPLCN_HOME_UPDATE_RELAUNCH_READY"\n';
      await fs.writeFile(executable(target), old, { mode: 0o700 });
      await fs.writeFile(executable(replacement), updated, { mode: 0o700 });
      const { dev, ino } = await fs.lstat(target, { bigint: true });
      const running = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
      t.after(() => running.kill());
      const marker = path.join(fixture, 'restored');
      const helper = spawn(
        '/bin/sh',
        [
          path.resolve(__dirname, '../updates/install.sh'),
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
          env: {
            ...process.env,
            FCPLCN_TEST_RESTORED: marker,
            FCPLCN_HOME_UPDATE_PRODUCT: 'FCPLCn Home',
            FCPLCN_HOME_UPDATE_VERSION: '1.0.1',
          },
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
