'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm, readFile, lstat, symlink } = require('node:fs/promises');
const { availableParallelism, tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { FirmwareService } = require('../src/firmware.cjs');

const posixOnly = { skip: process.platform === 'win32' && 'Exercises the POSIX Bash launcher and process group behavior.' };
const windowsOnly = { skip: process.platform !== 'win32' && 'Exercises the native Windows PowerShell launcher.' };

async function fixture(t, script, powershell) {
  const temporary = process.platform === 'win32' ? process.env.RUNNER_TEMP || tmpdir() : tmpdir();
  const source = await mkdtemp(path.join(temporary, 'fcplcn-flasher-test-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  await mkdir(path.join(source, 'config'));
  await writeFile(
    path.join(source, 'config/firmware-profiles.json'),
    JSON.stringify({ universal: 'Универсальная', 'fcplcn-161608-1v0': 'FCPLCN-161608-1v0' }),
  );
  await writeFile(path.join(source, 'install.sh'), '#!/bin/bash\n' + (script || 'exit 1'));
  if (process.platform === 'win32') {
    const root = await mkdtemp(path.join(temporary, 'fcplcn-flasher-root-'));
    const previousRoot = process.env.FCPLCN_WINDOWS_ROOT;
    const previousResources = process.resourcesPath;
    process.env.FCPLCN_WINDOWS_ROOT = root;
    t.after(async () => {
      if (previousRoot === undefined) delete process.env.FCPLCN_WINDOWS_ROOT;
      else process.env.FCPLCN_WINDOWS_ROOT = previousRoot;
      if (previousResources === undefined) delete process.resourcesPath;
      else process.resourcesPath = previousResources;
      await rm(root, { recursive: true, force: true });
    });
    if (powershell) {
      process.resourcesPath = path.join(root, 'resources');
      const scripts = path.join(process.resourcesPath, 'windows');
      await mkdir(scripts, { recursive: true });
      await writeFile(path.join(scripts, 'firmware.ps1'),
        // Windows PowerShell 5.1 needs a BOM to read non-ASCII script literals.
        '\uFEFFparam([string]$Action, [string]$SourceDir, [string]$ToolsRoot, [string]$Profile, [string]$Port, [int]$Baud)\n' +
        '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\n' +
        '$ErrorActionPreference = "Stop"\n' + powershell, 'utf8');
    }
  }
  return source;
}

test('firmware catalog reports the selected source and existing profile bundles', async (t) => {
  const source = await fixture(t, 'exit 1');
  const bundle = path.join(source, 'firmware/dist/universal');
  await mkdir(bundle, { recursive: true });
  for (const name of ['firmware-profile.json', 'SHA256SUMS']) {
    await writeFile(path.join(bundle, name), '');
  }
  const service = new FirmwareService({ sourceDir: source });
  const info = await service.info();
  assert.equal(info.source, source);
  assert.equal(info.flashReady, false);
  assert.deepEqual(info.profiles, [
    { id: 'universal', name: 'Универсальная', bundle, bundleReady: true },
    {
      id: 'fcplcn-161608-1v0',
      name: 'FCPLCN-161608-1v0',
      bundle: path.dirname(bundle),
      bundleReady: false,
    },
  ]);
});

test('flash command sends the validated profile, serial port and baud to the existing CLI', posixOnly, async (t) => {
  const source = await fixture(t, 'printf \'%s\\n\' "$@"');
  let output = '';
  const states = [];
  const service = new FirmwareService({
    sourceDir: source,
    onOutput: (text) => {
      output += text;
    },
    onState: (state) => states.push(state),
  });
  const result = await service.execute('flash', {
    profile: 'universal',
    port: '/dev/ttyACM0',
    baud: 460800,
  });
  assert.deepEqual(result, { ok: true, code: 0 });
  assert.deepEqual(output.trim().split('\n'), [
    'firmware',
    'flash',
    '--profile',
    'universal',
    '--port',
    '/dev/ttyACM0',
    '--baud',
    '460800',
    '--yes',
  ]);
  assert.deepEqual(states, [
    { action: 'flash', running: true },
    { action: 'flash', running: false },
  ]);
  assert.equal(service.busy, false);

  output = '';
  for (const input of [
    { profile: '../unknown', port: '/dev/ttyACM0', baud: 115200 },
    { profile: 'universal', port: '/dev/../bad', baud: 115200 },
    { profile: 'universal', port: '/dev/ttyACM0', baud: -1 },
  ]) {
    assert.equal((await service.execute('flash', input)).ok, false);
  }
  assert.equal(output, '');
});

test('native Windows firmware operation receives the selected COM port, profile and baud', windowsOnly, async (t) => {
  const source = await fixture(t, null,
    'Write-Output $Action\nWrite-Output $Profile\nWrite-Output $Port\nWrite-Output $Baud\n' +
    'if (-not (Test-Path -LiteralPath $SourceDir -PathType Container)) { exit 1 }\n' +
    'if ($ToolsRoot -ne (Join-Path $env:FCPLCN_WINDOWS_ROOT "tools")) { exit 2 }\nexit 0\n');
  let output = '';
  const service = new FirmwareService({ sourceDir: source, onOutput: (text) => { output += text; } });
  assert.deepEqual(await service.execute('flash', { profile: 'universal', port: 'COM14', baud: 460800 }),
    { ok: true, code: 0 });
  assert.deepEqual(output.trim().split(/\r?\n/), ['flash', 'universal', 'COM14', '460800']);
  output = '';
  assert.equal((await service.execute('flash', { profile: 'universal', port: '/dev/ttyACM0', baud: 460800 })).ok, false);
  assert.equal(output, '');
});

for (const cancelled of [false, true]) {
  test(`flash retains its single operation through a ${cancelled ? 'cancelled' : 'successful'} low-baud retry`, { timeout: 20000 }, async (t) => {
    const retryMessage = 'FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.';
    const source = await fixture(t,
      `printf '%s\\n' '${retryMessage}'\n` +
      'while [ ! -f finish-retry ]; do sleep 0.02; done\n' +
      'printf "Flash verified\\n"',
      `Write-Output '${retryMessage}'\n` +
      'while (-not (Test-Path -LiteralPath (Join-Path $SourceDir "finish-retry"))) { Start-Sleep -Milliseconds 20 }\n' +
      'Write-Output "Flash verified"\nexit 0\n');
    const ready = Promise.withResolvers();
    let output = '';
    const states = [];
    const service = new FirmwareService({
      sourceDir: source,
      onOutput: (text) => {
        output += text;
        if (output.includes(retryMessage)) ready.resolve();
      },
      onState: (state) => states.push(state),
    });
    t.after(() => service.stop());
    const port = process.platform === 'win32' ? 'COM14' : '/dev/ttyACM0';
    const running = service.execute('flash', { profile: 'universal', port, baud: 460800 });
    await ready.promise;
    assert.equal(service.busy, true);
    assert.deepEqual(states, [{ action: 'flash', running: true }]);
    assert.equal((await service.execute('tools')).ok, false);
    if (cancelled) await service.stop();
    else await writeFile(path.join(source, 'finish-retry'), '');
    assert.deepEqual(await running, cancelled
      ? { ok: false, code: 130, error: 'Операция прервана.' }
      : { ok: true, code: 0 });
    assert.equal(output.includes('Flash verified'), !cancelled);
    assert.equal(service.busy, false);
    assert.deepEqual(states, [
      { action: 'flash', running: true },
      { action: 'flash', running: false },
    ]);
  });
}

test('a running build excludes a second operation and can stop its process group', posixOnly, async (t) => {
  const source = await fixture(t, 'printf "started\\n"\nsleep 30 &\nwait');
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const service = new FirmwareService({
    sourceDir: source,
    onOutput: (text) => {
      if (text.includes('started')) started();
    },
  });
  t.after(() => service.stop());
  const running = service.execute('build', { profile: 'universal' });
  await ready;
  assert.equal(service.busy, true);
  assert.equal((await service.execute('tools')).ok, false);
  await service.stop();
  assert.deepEqual(await running, { ok: false, code: 130, error: 'Операция прервана.' });
  assert.equal(service.busy, false);
});

test('build uses the available CPU count unless an explicit job limit is supplied', async (t) => {
  const source = await fixture(t, 'printf "%s\\n" "$IDF_PY_BUILD_JOBS"', 'Write-Output $env:IDF_PY_BUILD_JOBS\nexit 0\n');
  const original = process.env.IDF_PY_BUILD_JOBS;
  t.after(() => {
    if (original === undefined) delete process.env.IDF_PY_BUILD_JOBS;
    else process.env.IDF_PY_BUILD_JOBS = original;
  });
  let output = '';
  const service = new FirmwareService({ sourceDir: source, onOutput: (text) => { output += text; } });
  delete process.env.IDF_PY_BUILD_JOBS;
  assert.equal((await service.execute('build', { profile: 'universal' })).ok, true);
  assert.equal(output.trim(), String(availableParallelism()));
  process.env.IDF_PY_BUILD_JOBS = '2';
  output = '';
  assert.equal((await service.execute('build', { profile: 'universal' })).ok, true);
  assert.equal(output.trim(), '2');
});

test('failed build streams raw output and returns structured compiler diagnostics', async (t) => {
  const source = await fixture(
    t,
    'printf "[1/8] Building app\\n"\nprintf "/tmp/main.cpp:37:4: error: expected ;\\n" >&2\nexit 2',
    'Write-Output "[1/8] Building app"\n[Console]::Error.WriteLine("/tmp/main.cpp:37:4: error: expected ;")\nexit 2\n',
  );
  let output = '';
  const progress = [];
  const service = new FirmwareService({
    sourceDir: source,
    onOutput: (text) => {
      output += text;
    },
    onProgress: (value) => progress.push(value),
  });
  const result = await service.execute('build', { profile: 'universal' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 2);
  assert.deepEqual(result.diagnostics, [
    { file: '/tmp/main.cpp', line: 37, column: 4, message: 'expected ;' },
  ]);
  assert.match(output, /Building app/);
  assert.match(output, /main.cpp:37:4/);
  assert.deepEqual(progress.at(-1), {
    phase: 'compile',
    label: 'Сборка прошивки',
    completed: 1,
    total: 8,
    detail: 'Building app',
  });
});

test('tools preparation reports its final 5/5 progress from the existing CLI', async (t) => {
  const source = await fixture(
    t,
    'printf "[>] [==============....] 4/5  Проверка инструментов\\n[+] [==================] 5/5  Проверка инструментов\\n"',
    'Write-Output "[>] [==============....] 4/5  Проверка инструментов"\n' +
      'Write-Output "[+] [==================] 5/5  Проверка инструментов"\nexit 0\n',
  );
  const progress = [];
  const service = new FirmwareService({
    sourceDir: source,
    onProgress: (value) => progress.push(value),
  });
  assert.deepEqual(await service.execute('tools'), { ok: true, code: 0 });
  assert.deepEqual(progress.at(-1), {
    phase: 'tools',
    label: 'Проверка инструментов',
    completed: 5,
    total: 5,
    detail: 'Этап завершён',
  });
});

test('failed tools preparation includes the stage, sudo output, CLI error and terminal fallback', posixOnly, async (t) => {
  const source = await fixture(
    t,
    'printf "[>] [..................] 0/5  Системные зависимости\\n"\n' +
      'printf "sudo: a terminal is required to read the password\\n" >&2\n' +
      'printf "[!] [..................] 0/5  Сбой на этапе «Системные зависимости».\\n" >&2\n' +
      'printf "FCPLCn: Не удалось установить пакеты.\\n" >&2\nexit 1',
  );
  const service = new FirmwareService({ sourceDir: source });
  const result = await service.execute('tools');
  assert.equal(result.ok, false);
  assert.equal(result.code, 1);
  assert.match(result.diagnostics[0].message, /Сбой на этапе «Системные зависимости»/);
  assert.ok(result.diagnostics.some(({ message }) => message.startsWith('sudo:')));
  assert.ok(
    result.diagnostics.some(({ message }) => message.includes('Не удалось установить пакеты')),
  );
  assert.match(result.diagnostics.at(-1).message, /\.\/install\.sh firmware tools/);
});

test('cancelled tools preparation does not report failure diagnostics or pretend to complete stages', { timeout: 20000 }, async (t) => {
  const source = await fixture(
    t,
    'printf "[>] [..................] 0/5  Системные зависимости\\n"\nsleep 30',
    'Write-Output "[>] [..................] 0/5  Системные зависимости"\nStart-Sleep -Seconds 30\n',
  );
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const progress = [];
  const service = new FirmwareService({
    sourceDir: source,
    onProgress: (value) => {
      progress.push(value);
      if (value.completed === 0) started();
    },
  });
  t.after(() => service.stop());
  const running = service.execute('tools');
  await ready;
  await service.stop();
  assert.deepEqual(await running, { ok: false, code: 130, error: 'Операция прервана.' });
  assert.equal(progress.at(-1).completed, 0);
});

async function cleanFixture(t, onProgress = () => {}) {
  const source = await fixture(t,
    'printf "%s\\n%s\\n" "$FCPLCN_BASE_BUILD_DIR" "${CCACHE_DISABLE:-}"\n' +
    '[ ! -f fail-build ]',
    'Write-Output $env:FCPLCN_BASE_BUILD_DIR\n' +
    'Write-Output ([string]$env:CCACHE_DISABLE)\n' +
    'if (Test-Path -LiteralPath (Join-Path $SourceDir "fail-build")) { exit 1 }\n' +
    'exit 0\n');
  let output = '';
  const service = new FirmwareService({ sourceDir: source, onProgress, onOutput: (text) => { output += text; } });
  const operation = { profile: 'universal' };
  assert.equal((await service.execute('build', operation)).ok, true);
  const build = output.split(/\r?\n/)[0];
  t.after(() => rm(path.dirname(build), { recursive: true, force: true }));
  const executeBuild = async () => {
    output = '';
    const result = await service.execute('build', operation);
    return { result, ccache: output.split(/\r?\n/)[1] || '' };
  };
  return { source, service, operation, build, executeBuild };
}

test('clean removes only the selected build tree, reports actual entries and retains the published bundle', async (t) => {
  const progress = [];
  const { source, service, operation, build } = await cleanFixture(t, (event) => progress.push(event));
  progress.length = 0;
  const otherBuild = path.join(path.dirname(build), 'fcplcn-161608-1v0');
  const bundle = service.bundle(operation.profile);
  const sourceFile = path.join(source, 'source.cpp');
  for (const directory of [path.join(build, 'objects', 'inner'), otherBuild, bundle])
    await mkdir(directory, { recursive: true });
  for (const [file, contents] of [
    [path.join(build, 'CMakeCache.txt'), 'cache'],
    [path.join(build, 'sdkconfig'), 'generated settings'],
    [path.join(build, 'objects', 'inner', 'main.cpp.obj'), 'object'],
    [path.join(otherBuild, 'other.obj'), 'other profile'],
    [path.join(bundle, 'firmware-profile.json'), 'manifest'],
    [path.join(bundle, 'SHA256SUMS'), 'sha'],
    [path.join(bundle, 'FCPLCn.bin'), 'published firmware'],
    [sourceFile, 'source'],
  ]) await writeFile(file, contents);
  await symlink(source, path.join(build, 'objects', 'external'), 'junction');
  const running = service.execute('clean', operation);
  assert.equal(service.busy, true);
  assert.equal((await service.execute('build', operation)).ok, false);
  // Clean must finish rather than reporting a cancellation after partial deletion.
  const stopped = service.stop();
  assert.deepEqual(await running, { ok: true, code: 0 });
  await stopped;
  assert.equal(service.busy, false);
  await assert.rejects(lstat(build), { code: 'ENOENT' });
  assert.equal(await readFile(sourceFile, 'utf8'), 'source');
  assert.equal(await readFile(path.join(otherBuild, 'other.obj'), 'utf8'), 'other profile');
  assert.equal(await readFile(path.join(bundle, 'FCPLCn.bin'), 'utf8'), 'published firmware');
  assert.equal(await readFile(`${build}.cold`, 'utf8'), '');
  assert.deepEqual(progress[0], { phase: 'clean', label: 'Очистка каталога сборки', detail: 'Подсчёт файлов…' });
  assert.deepEqual(progress.at(-1), { phase: 'clean', label: 'Очистка каталога сборки', completed: 7, total: 7, detail: 'universal' });
  assert.ok(progress.some((event) => event.completed > 0 && event.completed < 7 && event.detail.endsWith('main.cpp.obj')));
  const profiles = (await service.info()).profiles;
  assert.equal(profiles[0].coldBuildPending, true);
  assert.equal(profiles[0].bundleReady, true);
  assert.equal(profiles[1].coldBuildPending, undefined);
});

test('clean unlinks a linked profile root without following it', async (t) => {
  const { source, service, operation, build } = await cleanFixture(t);
  await mkdir(path.dirname(build), { recursive: true });
  await symlink(source, build, 'junction');
  assert.equal((await service.execute('clean', operation)).ok, true);
  await assert.rejects(lstat(build), { code: 'ENOENT' });
  assert.ok((await lstat(path.join(source, 'config', 'firmware-profiles.json'))).isFile());
});

test('clean rejects an unsafe catalogue key and a redirected per-source directory', async (t) => {
  const { source, service, operation, build } = await cleanFixture(t);
  await writeFile(path.join(source, 'config', 'firmware-profiles.json'), JSON.stringify({
    '../source': 'unsafe', universal: 'Универсальная',
  }));
  const outside = path.join(source, 'outside');
  await mkdir(outside);
  await mkdir(path.join(outside, 'universal'));
  await writeFile(path.join(outside, 'universal', 'source.cpp'), 'source');
  await mkdir(path.dirname(path.dirname(build)), { recursive: true });
  await symlink(outside, path.dirname(build), 'junction');
  for (const profile of ['../source', 'unknown', '', 'universal'])
    assert.equal((await service.execute('clean', { profile })).ok, false);
  assert.equal(await readFile(path.join(outside, 'universal', 'source.cpp'), 'utf8'), 'source');
});

test('clean of an empty cache marks only that profile for a cold rebuild and consumes the marker on success', async (t) => {
  const progress = [];
  const { source, service, operation, build, executeBuild } = await cleanFixture(t, (event) => progress.push(event));
  assert.equal((await service.execute('clean', operation)).ok, true);
  assert.equal(progress.at(-1).completed, 0);
  assert.equal(progress.at(-1).total, 0);
  // Simulate reopening the application and a failed build after cleaning.
  const reopened = new FirmwareService({ sourceDir: source });
  assert.equal((await reopened.info()).profiles[0].coldBuildPending, true);
  await writeFile(path.join(source, 'fail-build'), '');
  let buildRun = await executeBuild();
  assert.equal(buildRun.result.ok, false);
  assert.equal(buildRun.ccache, '1');
  assert.ok((await lstat(`${build}.cold`)).isFile());
  await rm(path.join(source, 'fail-build'));
  buildRun = await executeBuild();
  assert.equal(buildRun.result.ok, true);
  assert.equal(buildRun.ccache, '1');
  await assert.rejects(lstat(`${build}.cold`), { code: 'ENOENT' });
  assert.equal((await reopened.info()).profiles[0].coldBuildPending, undefined);
  buildRun = await executeBuild();
  assert.equal(buildRun.ccache, process.env.CCACHE_DISABLE || '');
});
