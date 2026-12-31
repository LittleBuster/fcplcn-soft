/**
 * @file firmware.test.cts
 * @brief Firmware operation tests with disposable projects and simulated native commands.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const childProcess: typeof import('node:child_process') = require('node:child_process');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { readFileSync, statSync }: typeof import('node:fs') = require('node:fs');
const {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readFile,
  lstat,
  symlink,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { availableParallelism, tmpdir }: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const test: typeof import('node:test') = require('node:test');
const {
  FirmwareService,
}: typeof import('../src/firmware.cjs') = require('../.build/src/firmware.cjs');

const posixOnly = {
  skip:
    process.platform === 'win32' && 'Exercises the POSIX Bash launcher and process group behavior.',
};
const windowsOnly = {
  skip: process.platform !== 'win32' && 'Exercises the native Windows PowerShell launcher.',
};

/** @brief Prepare an isolated source tree with test launchers for each platform. */
async function fixture(
  t: import('node:test').TestContext,
  script?: string | null,
  powershell?: string,
) {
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
    const runtime: { resourcesPath?: string } = process;
    const previousResources = runtime.resourcesPath;
    process.env.FCPLCN_WINDOWS_ROOT = root;
    t.after(async () => {
      if (previousRoot === undefined) delete process.env.FCPLCN_WINDOWS_ROOT;
      else process.env.FCPLCN_WINDOWS_ROOT = previousRoot;
      if (previousResources === undefined) delete runtime.resourcesPath;
      else runtime.resourcesPath = previousResources;
      await rm(root, { recursive: true, force: true });
    });
    if (powershell) {
      runtime.resourcesPath = path.join(root, 'resources');
      const scripts = path.join(runtime.resourcesPath, 'windows');
      await mkdir(scripts, { recursive: true });
      await writeFile(
        path.join(scripts, 'firmware.ps1'),
        // Windows PowerShell 5.1 needs a BOM to read non-ASCII script literals.
        '\uFEFFparam([string]$Action, [string]$SourceDir, [string]$ToolsRoot, [string]$Profile, [string]$Port, [int]$Baud)\n' +
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\n' +
          '$ErrorActionPreference = "Stop"\n' +
          powershell,
        'utf8',
      );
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
  assert.equal(info.binaryReady, false);
  assert.deepEqual(info.missingBinaryTools, ['esptool', 'pyserial']);
  assert.deepEqual(info.profiles, [
    {
      id: 'universal',
      name: 'Универсальная',
      bundle,
      bundleReady: true,
      bundleSha256: createHash('sha256').digest('hex'),
    },
    {
      id: 'fcplcn-161608-1v0',
      name: 'FCPLCN-161608-1v0',
      bundle: path.dirname(bundle),
      bundleReady: false,
    },
  ]);
});

test('only TypeScript web sources require a separate Node.js 24+ runtime', async (t) => {
  const source = await fixture(t);
  const service = new FirmwareService({ sourceDir: source });
  const original = process.env.FCPLCN_WEB_ROOT;
  delete process.env.FCPLCN_WEB_ROOT;
  t.after(() => {
    if (original === undefined) delete process.env.FCPLCN_WEB_ROOT;
    else process.env.FCPLCN_WEB_ROOT = original;
  });
  let version = '';
  const probes = t.mock.method(
    childProcess,
    'execFile',
    (
      program: string,
      args: string[],
      _settings: unknown,
      finish: (error: Error | null, version: string) => void,
    ) => {
      assert.deepEqual(args, ['--version']);
      assert.equal(path.basename(program), 'node');
      finish(version ? null : new Error('ENOENT'), version);
    },
  );
  const run = t.mock.method(service, 'runCommand', async () => ({ code: 0 }));
  const entry = path.join(source, 'firmware/web/app');
  const setup = path.join(source, 'firmware/setup_web/setup');
  for (const file of [entry, setup]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file + '.js', '');
  }
  assert.equal((await service.info()).nodeRequired, false);
  assert.equal(probes.mock.callCount(), 0);
  await writeFile(setup + '.ts', '');
  assert.equal((await service.info()).nodeReady, false);
  await rm(setup + '.ts');
  await writeFile(entry + '.ts', '');
  version = 'v23.11.0';
  const status = await service.info();
  assert.equal(status.nodeRequired, true);
  assert.equal(status.nodeReady, false);
  assert.match((await service.execute('build', { profile: 'universal' })).error!, /Node.js 24/);
  assert.equal(run.mock.callCount(), 0);
  version = 'v24.0.0\n';
  assert.equal((await service.info()).nodeReady, true);
  process.env.FCPLCN_WEB_ROOT = path.join(source, 'staged');
  await mkdir(path.join(source, 'staged/web'), { recursive: true });
  await writeFile(path.join(source, 'staged/web/app.js'), '');
  assert.equal((await service.info()).nodeRequired, false);
});

/** @brief Publish the two bundle files shown in the Flasher profile selector. */
async function publishBundle(source: string) {
  const bundle = path.join(source, 'firmware/dist/universal');
  await mkdir(bundle, { recursive: true });
  await writeFile(path.join(bundle, 'firmware-profile.json'), '{}');
  const checksum = path.join(bundle, 'SHA256SUMS');
  await writeFile(checksum, 'a'.repeat(64) + '  FCPLCn.bin\r\n');
  return checksum;
}

test('a different checkout or a republished profile never reaches the writer', async (t) => {
  const source = await fixture(t);
  const checksum = await publishBundle(source);
  const service = new FirmwareService({ sourceDir: source });
  const run = t.mock.method(service, 'runCommand', async () => ({ code: 0 }));
  const { bundleSha256 } = (await service.info()).profiles[0];
  assert.equal(
    bundleSha256,
    createHash('sha256')
      .update(await readFile(checksum))
      .digest('hex'),
  );
  const options = { source, profile: 'universal', port: binaryPort, baud: 115200, bundleSha256 };
  await service.verifyBundle(options);
  for (const action of ['flash', 'build', 'tools', 'clean'] as const) {
    assert.match(
      (await service.execute(action, { ...options, source: source + '-old' })).error!,
      /Проект изменился/,
    );
  }
  await writeFile(checksum, 'b'.repeat(64) + '  FCPLCn.bin\r\n');
  assert.match((await service.execute('flash', options)).error!, /Комплект прошивки изменился/);
  assert.equal(run.mock.callCount(), 0);
});

test(
  'a CLI identity mismatch during retry requests a fresh USB selection',
  posixOnly,
  async (t) => {
    const message = 'USB-порт изменился. Выберите плату заново.';
    const source = await fixture(t, `echo 'FCPLCn: ${message}' >&2\nexit 1`);
    await publishBundle(source);
    const service = new FirmwareService({ sourceDir: source });
    const { bundleSha256 } = (await service.info()).profiles[0];
    const result = await service.execute('flash', {
      profile: 'universal',
      source,
      bundleSha256,
      port: binaryPort,
      baud: 115200,
      portIdentity: JSON.stringify({ path: binaryPort }),
    });
    assert.equal(result.portInvalid, true);
    assert.equal(result.error, message);
  },
);

test('source flash revalidates the device and binds the CLI retry to that selection', async (t) => {
  const source = await fixture(t);
  const selected = { path: binaryPort, serialNumber: 'test-plc' };
  const portIdentity = JSON.stringify(selected);
  let checks = 0;
  const service = new FirmwareService({
    sourceDir: source,
    async verifyPort(port, identity) {
      assert.equal(port, selected.path);
      assert.equal(identity, portIdentity);
      if (++checks > 2) throw new Error('USB changed');
      return selected;
    },
  });
  const run = t.mock.method(
    service,
    'runCommand',
    async (..._args: Parameters<typeof service.runCommand>) => ({ code: 0 }),
  );
  await publishBundle(source);
  const { bundleSha256 } = (await service.info()).profiles[0];
  const options = {
    profile: 'universal',
    source,
    bundleSha256,
    port: selected.path,
    portIdentity,
    baud: 460800,
  };
  const cli = path.join(source, 'deploy/python/lib/firmware_operations.py');
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, 'pass');
  assert.match((await service.execute('flash', options)).error!, /115200/);
  assert.equal(run.mock.callCount(), 0);
  assert.equal((await service.execute('flash', { ...options, baud: 115200 })).ok, true);
  await writeFile(cli, 'os.getenv("FCPLCN_FLASH_PORT_IDENTITY")');
  assert.match((await service.execute('flash', options)).error!, /115200/);
  assert.equal(run.mock.callCount(), 1);
  await writeFile(
    cli,
    await readFile(path.resolve(__dirname, '../../deploy/python/lib/firmware_operations.py')),
  );
  assert.equal((await service.execute('flash', options)).ok, true);
  assert.equal(run.mock.calls[1].arguments[2].FCPLCN_FLASH_PORT_IDENTITY, portIdentity);
  assert.equal(run.mock.calls[1].arguments[2].FCPLCN_FLASH_BUNDLE_SHA256, bundleSha256);
  assert.match((await service.execute('flash', options)).error!, /USB changed/);
  assert.equal(run.mock.callCount(), 2);
});

test(
  'flash command sends the validated profile, serial port and baud to the existing CLI',
  posixOnly,
  async (t) => {
    const source = await fixture(t, 'printf \'%s\\n\' "$@"');
    let output = '';
    const states: import('../src/contracts.cjs').Operation[] = [];
    const progress: import('../src/contracts.cjs').Progress[] = [];
    const service = new FirmwareService({
      sourceDir: source,
      onProgress: (event) => progress.push(event),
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
    assert.deepEqual(progress, []);

    output = '';
    for (const input of [
      { profile: '../unknown', port: '/dev/ttyACM0', baud: 115200 },
      { profile: 'universal', port: '/dev/../bad', baud: 115200 },
      { profile: 'universal', port: '/dev/ttyACM0', baud: -1 },
    ]) {
      assert.equal((await service.execute('flash', input)).ok, false);
    }
    assert.equal(output, '');
  },
);

test(
  'native Windows firmware operation receives the selected COM port, profile and baud',
  windowsOnly,
  async (t) => {
    const source = await fixture(
      t,
      null,
      'Write-Output $Action\nWrite-Output $Profile\nWrite-Output $Port\nWrite-Output $Baud\n' +
        'if (-not (Test-Path -LiteralPath $SourceDir -PathType Container)) { exit 1 }\n' +
        'if ($ToolsRoot -ne (Join-Path $env:FCPLCN_WINDOWS_ROOT "tools")) { exit 2 }\nexit 0\n',
    );
    let output = '';
    const service = new FirmwareService({
      sourceDir: source,
      onOutput: (text) => {
        output += text;
      },
    });
    assert.deepEqual(
      await service.execute('flash', { profile: 'universal', port: 'COM14', baud: 460800 }),
      { ok: true, code: 0 },
    );
    assert.deepEqual(output.trim().split(/\r?\n/), ['flash', 'universal', 'COM14', '460800']);
    output = '';
    assert.equal(
      (await service.execute('flash', { profile: 'universal', port: '/dev/ttyACM0', baud: 460800 }))
        .ok,
      false,
    );
    assert.equal(output, '');
  },
);

const binaryPort = process.platform === 'win32' ? 'COM14' : '/dev/ttyACM0';

/** @brief Create a build output directory with synthetic flash segments. */
async function bundleFixture(
  t: import('node:test').TestContext,
  profile: string,
  lines: string[],
  exitCode = 0,
) {
  const source = await fixture(
    t,
    lines.map((line) => `printf '%s\\n' '${line}'\n`).join('') + `exit ${exitCode}`,
    lines.map((line) => `Write-Output '${line}'\n`).join('') + `exit ${exitCode}\n`,
  );
  const progress: import('../src/contracts.cjs').Progress[] = [];
  let output = '';
  const service = new FirmwareService({
    sourceDir: source,
    onProgress: (event) => progress.push(event),
    onOutput: (text) => {
      output += text;
    },
  });
  const product = require('../../config/product.json');
  await writeFile(path.join(source, 'config/product.json'), JSON.stringify(product));
  const directory = service.bundle(profile);
  for (const [file, size] of [
    ['bootloader/bootloader.bin', 16384],
    ['partition_table/partition-table.bin', 3072],
    ['ota_data_initial.bin', 8192],
    [`${product.name}.bin`, 37888],
  ] as const) {
    const target = path.join(directory, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, Buffer.alloc(size));
  }
  const flash = () => service.execute('flash', { profile, port: binaryPort, baud: 460800 });
  return { flash, progress, directory, output: () => output };
}

test('source flash measures the selected bundle and resets on the CLI low-baud retry', async (t) => {
  const lines = [
    '[>] [............] 0/3  Проверка комплекта прошивки',
    'Writing at 0x00004000 100.0%',
    'Writing at 0x00008c00 100.0%',
    'Writing at 0x00011000 100.0%',
    'Writing at 0x00021400 18.5%',
    'FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.',
    'Writing at 0x00004000 100.0%',
    'Writing at 0x00029400 100.0%',
    'Verifying written data...',
  ];
  const { flash, progress, output } = await bundleFixture(t, 'universal', lines);
  assert.deepEqual(await flash(), { ok: true, code: 0 });
  assert.deepEqual(output().trim().split(/\r?\n/), lines);
  assert.ok(progress.every((event) => event.action === 'flash' && event.total === 65536));
  assert.deepEqual(
    progress.map((event) => event.percent),
    [25, 29, 42, 50, 0, 25, 99, 99],
  );
  assert.equal(progress[4].baud, 115200);
  assert.equal(progress[4].retry, true);
  assert.equal(progress.at(-1)!.label, 'Проверка записи');
});

test('source flash retains CLI failures without compiler diagnostics', async (t) => {
  const { flash, progress } = await bundleFixture(
    t,
    'fcplcn-161608-1v0',
    ['Writing at 0x00004000 100.0%'],
    2,
  );
  const result = await flash();
  assert.deepEqual(result, { ok: false, code: 2, error: 'Операция завершилась с кодом 2.' });
  assert.deepEqual(
    progress.map((event) => event.percent),
    [25],
  );
});

test('source flash leaves an incomplete bundle to the CLI without byte progress', async (t) => {
  const incomplete = await bundleFixture(t, 'universal', ['Writing at 0x00004000 100.0%']);
  await rm(path.join(incomplete.directory, 'ota_data_initial.bin'));
  assert.deepEqual(await incomplete.flash(), { ok: true, code: 0 });
  assert.deepEqual(incomplete.progress, []);
});

test('source flash runs with legacy CLI output without making up percentages', async (t) => {
  const legacy = await bundleFixture(t, 'universal', [
    'Verifying written data...',
    'Hash of data verified.',
  ]);
  assert.deepEqual(await legacy.flash(), { ok: true, code: 0 });
  assert.deepEqual(legacy.progress, []);
});

/** @brief Construct a valid in-memory application or combined image for a test. */
function testBinary(kind: 'full' | 'app' = 'full') {
  const segments = [
    { offset: '0x0', data: Buffer.from('boot') },
    { offset: '0x8000', data: Buffer.from('table') },
    { offset: '0xf000', data: Buffer.alloc(8192, 0xff) },
    { offset: '0x20000', data: Buffer.from('app') },
  ];
  return {
    name: '../untrusted name.bin',
    kind,
    segments: kind === 'full' ? segments : segments.slice(2),
  };
}

/** @brief Create a fake managed Python installation with module metadata. */
async function fakeTools(source: string) {
  const python = path.join(
    source,
    'tools/esp/.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  );
  await mkdir(path.dirname(python), { recursive: true });
  await writeFile(python, '', { mode: 0o700 });
  const packages = path.join(
    source,
    'tools/esp/.venv',
    process.platform === 'win32' ? 'Lib' : 'lib/python3.12',
    'site-packages',
  );
  for (const [module, distribution] of [
    ['esptool', 'esptool-5.6.0'],
    ['serial', 'pyserial-3.5'],
  ]) {
    await mkdir(path.join(packages, module), { recursive: true });
    await writeFile(path.join(packages, module, '__init__.py'), '');
    await mkdir(path.join(packages, distribution + '.dist-info'));
  }
  return { python, packages };
}

/** @brief Record command arguments and staged files without accessing any hardware. */
async function binaryFixture(
  t: import('node:test').TestContext,
  script: string,
  onOutput: (text: string) => void = () => {},
) {
  // There is no profile catalogue, SDK, CLI or build.
  const source = await mkdtemp(path.join(tmpdir(), 'fcplcn прошивка-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  const { python } = await fakeTools(source);
  const states: import('../src/contracts.cjs').Operation[] = [];
  const calls: {
    executable: string;
    args: string[];
    cwd: string;
    files: { offset: string; data: Buffer }[];
  }[] = [];
  const progress: import('../src/contracts.cjs').Progress[] = [];
  let output = '';
  const service = new FirmwareService({
    sourceDir: source,
    onProgress: (event) => progress.push(event),
    onOutput(text) {
      output += text;
      onOutput(output);
    },
    onState: (state) => states.push(state),
  });
  t.after(() => service.stop());
  const run = service.runCommand.bind(service);
  const commandMock = t.mock.method(
    service,
    'runCommand',
    (...[operation, command, ...rest]: Parameters<typeof run>) => {
      // Keep the real process launcher, streams, cancellation and exit handling on all OSes.
      // A child Node process stands in for Python and never opens a serial port.
      const { executable, args, cwd } = command;
      assert.ok(cwd);
      const files = [];
      for (let index = args.indexOf('--flash-freq') + 2; index < args.length; index += 2) {
        const file = args[index + 1];
        assert.equal(path.dirname(file), cwd);
        if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
        files.push({ offset: args[index], data: readFileSync(file) });
      }
      if (process.platform !== 'win32') assert.equal(statSync(cwd).mode & 0o077, 0);
      calls.push({ executable, args, cwd, files });
      return run(
        operation,
        { executable: process.execPath, cwd, args: ['-e', script, '--', ...args] },
        ...rest,
      );
    },
  );
  return { service, commandMock, calls, states, progress, python, output: () => output };
}

test('a partial install identifies the missing module and blocks binary writes until repaired', async (t) => {
  const source = await fixture(t);
  const { packages } = await fakeTools(source);
  await writeFile(
    path.join(source, 'tools/esp/requirements.lock.txt'),
    'esptool==5.6.0\npyserial==3.5\n',
  );
  const service = new FirmwareService({ sourceDir: source });
  const entry = path.join(packages, 'serial/__init__.py');
  await rm(entry);
  assert.deepEqual((await service.info()).missingBinaryTools, ['pyserial']);
  const run = t.mock.method(service, 'runCommand', () => assert.fail('must not start esptool'));
  const result = await service.execute('flash', {
    binary: testBinary(),
    port: binaryPort,
    baud: 460800,
  });
  assert.match(result.error!, /pyserial/);
  assert.equal(run.mock.callCount(), 0);
  await writeFile(entry, '');
  assert.equal((await service.info()).binaryReady, true);
  await rm(path.join(packages, 'esptool-5.6.0.dist-info'), { recursive: true });
  assert.deepEqual((await service.info()).missingBinaryTools, ['esptool']);
});

test('only binary writes can reuse compatible tools from an earlier managed bundle', async (t) => {
  const root = await fixture(t);
  const lock = 'esptool==5.6.0\npyserial==3.5\n';
  const bundle = async (letter: string) => {
    const source = path.join(root, letter.repeat(24));
    await mkdir(path.join(source, 'tools/esp'), { recursive: true });
    await writeFile(path.join(source, 'source-id.txt'), letter.repeat(64));
    await writeFile(path.join(source, 'tools/esp/requirements.lock.txt'), lock);
    return source;
  };
  const previous = await bundle('a');
  const { python } = await fakeTools(previous);
  const source = await bundle('b');
  await mkdir(path.join(source, 'config'));
  await writeFile(path.join(source, 'config/firmware-profiles.json'), '{}');
  const service = new FirmwareService({ sourceDir: source, projectRoot: root });
  const info = await service.info();
  assert.equal(info.binaryReady, true);
  assert.equal(info.flashReady, false);
  assert.equal(info.toolchainReady, false);
  const run = t.mock.method(
    service,
    'runCommand',
    async (..._args: Parameters<typeof service.runCommand>) => ({ code: 0 }),
  );
  const options = { binary: testBinary(), port: binaryPort, baud: 460800 };
  assert.equal((await service.execute('flash', options)).ok, true);
  assert.equal(run.mock.calls[0].arguments[1].executable, python);
  assert.equal((await new FirmwareService({ sourceDir: source }).info()).binaryReady, false);
  await writeFile(path.join(previous, 'tools/esp/requirements.lock.txt'), lock + 'other==1.0\n');
  assert.equal((await service.info()).binaryReady, false);
  assert.equal((await service.execute('flash', options)).ok, false);
  assert.equal(run.mock.callCount(), 1);
  await writeFile(path.join(previous, 'tools/esp/requirements.lock.txt'), lock);
  await rm(path.join(previous, 'source-id.txt'));
  assert.equal((await service.info()).binaryReady, false);
});

for (const kind of ['full', 'app'] as const) {
  test(`binary ${kind} flashes only checked FCPLCn segments without a toolchain or profile`, async (t) => {
    const { service, calls, python, output } = await binaryFixture(
      t,
      'console.log("written"); console.error("verified")',
    );
    const binary = testBinary(kind);
    const result = await service.execute('flash', { binary, port: binaryPort, baud: 460800 });
    assert.deepEqual(result, { ok: true, code: 0 });
    assert.equal(calls.length, 1);
    const [{ executable, args, files, cwd }] = calls;
    assert.equal(executable, python);
    assert.deepEqual(args, [
      '-I',
      '-u',
      '-X',
      'utf8',
      '-m',
      'esptool',
      '--chip',
      'esp32s3',
      '--port',
      binaryPort,
      '--baud',
      '460800',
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
      ...binary.segments.flatMap(({ offset }) => [offset, path.join(cwd, `${offset}.bin`)]),
    ]);
    assert.deepEqual(files, binary.segments);
    assert.match(output(), /written/);
    assert.match(output(), /verified/);
    await assert.rejects(lstat(cwd), { code: 'ENOENT' });
  });
}

test('binary flash rejects a different controller before every write, including the retry', async (t) => {
  const { service, calls } = await binaryFixture(t, 'process.exitCode = 2');
  const selected = { path: binaryPort, serialNumber: 'test-plc' };
  const portIdentity = JSON.stringify(selected);
  let checks = 0;
  service.verifyPort = async (port, identity) => {
    assert.equal(port, selected.path);
    assert.equal(identity, portIdentity);
    if (++checks !== 1) throw new Error('USB changed');
    return selected;
  };
  const options = { binary: testBinary(), port: binaryPort, portIdentity, baud: 460800 };
  assert.match((await service.execute('flash', options)).error!, /USB changed/);
  assert.equal(checks, 2);
  assert.equal(calls.length, 1);
  await assert.rejects(lstat(calls[0].cwd), { code: 'ENOENT' });
  assert.match((await service.execute('flash', options)).error!, /USB changed/);
  assert.equal(checks, 3);
  assert.equal(calls.length, 1);
});

test('binary flash restarts actual write progress at zero on the 115200 baud retry', async (t) => {
  const script = `
    console.log("Writing at 0x00011000 100.0%");
    console.log("Writing at 0x00022000 45.1%");
    if (process.argv.includes('460800')) process.exitCode = 2;
    else console.log("Writing at 0x00026000 100.0%\\nVerifying written data...");
  `;
  const { service, progress, output } = await binaryFixture(t, script);
  const binary = testBinary('app');
  binary.segments[1].data = Buffer.alloc(0x6000);
  const result = await service.execute('flash', { binary, port: binaryPort, baud: 460800 });
  assert.equal(result.ok, true);
  assert.match(output(), /Writing at 0x00026000 100.0%/);
  assert.deepEqual(
    progress.map(({ baud, retry, percent }) => [baud, retry, percent]),
    [
      [460800, false, 0],
      [460800, false, 25],
      [460800, false, 50],
      [115200, true, 0],
      [115200, true, 25],
      [115200, true, 50],
      [115200, true, 99],
      [115200, true, 99],
    ],
  );
  assert.equal(progress[3].label, 'Повтор на 115200 бод');
  assert.equal(progress.at(-1)!.label, 'Проверка записи');
});

test('binary flash rejects invalid serial settings, missing Python and unsafe writes before spawning', async (t) => {
  const { service, python, commandMock } = await binaryFixture(t, 'process.exit(0)');
  const options = { binary: testBinary(), port: binaryPort, baud: 460800 };
  for (const change of [
    { port: '/dev/../bad' },
    { baud: 115199 },
    { baud: 2000001 },
    { baud: 460800.1 },
  ]) {
    assert.equal((await service.execute('flash', { ...options, ...change })).ok, false);
  }
  const { segments } = options.binary;
  for (const binary of [
    null,
    { kind: 'unknown', segments },
    { kind: 'app', segments },
    { kind: 'full', segments: segments.slice(1) },
    { kind: 'full', segments: segments.toReversed() },
    ...(
      [
        [0, { data: Buffer.alloc(0x8001) }],
        [1, { data: Buffer.alloc(0x1001) }],
        [2, { offset: '0x9000' }],
        [2, { data: Buffer.alloc(0x2000) }],
        [2, { data: Buffer.alloc(0x2001, 0xff) }],
        [3, { data: Buffer.alloc(0x600001) }],
        [3, { data: Buffer.alloc(0) }],
        [3, { data: '../app.bin' }],
      ] as const
    ).map(([index, change]) => ({
      kind: 'full',
      segments: segments.with(index, {
        ...segments[index],
        ...change,
      } as (typeof segments)[number]),
    })),
  ]) {
    // Deliberately pass a damaged image to the runtime validator.
    assert.equal(
      (
        await service.execute('flash', {
          ...options,
          binary: binary as import('../src/contracts.cjs').FirmwareImage,
        })
      ).ok,
      false,
    );
  }
  await rm(python);
  assert.match((await service.execute('flash', options)).error!, /инструменты ESP/);
  assert.equal(commandMock.mock.callCount(), 0);
  assert.equal(service.busy, false);
});

for (const [baud, code, retryCode] of [
  [460800, 1, 0],
  [460800, 2, 1],
  [460800, 130],
  [115200, 1],
  [921600, 2],
]) {
  test(`binary flash at ${baud} with exit ${code} ${retryCode == null ? 'stops' : 'retries once at 115200'}`, async (t) => {
    const script = `const speed = process.argv[process.argv.indexOf('--baud') + 1];
      process.exit(speed === '115200' ? ${retryCode ?? code} : ${code})`;
    const { service, calls, states, output } = await binaryFixture(t, script);
    const result = await service.execute('flash', {
      binary: testBinary('app'),
      port: binaryPort,
      baud,
    });
    assert.equal(result.ok, retryCode === 0);
    assert.equal(result.code, retryCode ?? code);
    assert.equal(calls.length, retryCode == null ? 1 : 2);
    assert.equal(output().includes('Повторяю на 115200 бод.'), retryCode != null);
    if (retryCode != null) {
      assert.deepEqual(
        calls[1].args,
        calls[0].args.with(calls[0].args.indexOf('--baud') + 1, '115200'),
      );
      assert.deepEqual(calls[1].files, calls[0].files);
    }
    assert.deepEqual(states, [
      { action: 'flash', running: true },
      { action: 'flash', running: false },
    ]);
    await assert.rejects(lstat(calls[0].cwd), { code: 'ENOENT' });
  });
}

for (const attempt of [1, 2]) {
  test(
    `binary flash keeps the lock and drops staged files when stopped during attempt ${attempt}`,
    { timeout: 20000 },
    async (t) => {
      const ready = Promise.withResolvers<void>();
      const script = `if (${attempt} === 2 && process.argv.includes('460800')) process.exit(1);
      console.log("flash running"); setInterval(() => {}, 1000)`;
      const { service, calls } = await binaryFixture(t, script, (text) => {
        if (text.includes('flash running')) ready.resolve();
      });
      const running = service.execute('flash', {
        binary: testBinary(),
        port: binaryPort,
        baud: 460800,
      });
      await Promise.race([ready.promise, running]);
      assert.equal(service.busy, true);
      assert.equal((await service.execute('tools')).ok, false);
      await service.stop();
      assert.deepEqual(await running, { ok: false, code: 130, error: 'Операция прервана.' });
      assert.equal(service.busy, false);
      assert.equal(calls.length, attempt);
      await assert.rejects(lstat(calls[0].cwd), { code: 'ENOENT' });
    },
  );
}

test('cancellation between binary attempts never starts a second write', async (t) => {
  const { service, calls } = await binaryFixture(t, 'process.exit(1)', (text) => {
    if (text.includes('Повторяю на 115200 бод.')) void service.stop();
  });
  const result = await service.execute('flash', {
    binary: testBinary(),
    port: binaryPort,
    baud: 460800,
  });
  assert.deepEqual(result, { ok: false, code: 130, error: 'Операция прервана.' });
  assert.equal(calls.length, 1);
  await assert.rejects(lstat(calls[0].cwd), { code: 'ENOENT' });
});

for (const cancelled of [false, true]) {
  test(
    `flash retains its single operation through a ${cancelled ? 'cancelled' : 'successful'} low-baud retry`,
    { timeout: 20000 },
    async (t) => {
      const retryMessage = 'FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.';
      const source = await fixture(
        t,
        `printf '%s\\n' '${retryMessage}'\n` +
          'while [ ! -f finish-retry ]; do sleep 0.02; done\n' +
          'printf "Flash verified\\n"',
        `Write-Output '${retryMessage}'\n` +
          'while (-not (Test-Path -LiteralPath (Join-Path $SourceDir "finish-retry"))) { Start-Sleep -Milliseconds 20 }\n' +
          'Write-Output "Flash verified"\nexit 0\n',
      );
      const ready = Promise.withResolvers<void>();
      let output = '';
      const states: import('../src/contracts.cjs').Operation[] = [];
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
      assert.deepEqual(
        await running,
        cancelled ? { ok: false, code: 130, error: 'Операция прервана.' } : { ok: true, code: 0 },
      );
      assert.equal(output.includes('Flash verified'), !cancelled);
      assert.equal(service.busy, false);
      assert.deepEqual(states, [
        { action: 'flash', running: true },
        { action: 'flash', running: false },
      ]);
    },
  );
}

test(
  'a running build excludes a second operation and can stop its process group',
  posixOnly,
  async (t) => {
    const source = await fixture(t, 'printf "started\\n"\nsleep 30 &\nwait');
    const { resolve: started, promise: ready } = Promise.withResolvers<void>();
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
  },
);

test('build uses the available CPU count unless an explicit job limit is supplied', async (t) => {
  const source = await fixture(
    t,
    'printf "%s\\n" "$IDF_PY_BUILD_JOBS"',
    'Write-Output $env:IDF_PY_BUILD_JOBS\nexit 0\n',
  );
  const original = process.env.IDF_PY_BUILD_JOBS;
  t.after(() => {
    if (original === undefined) delete process.env.IDF_PY_BUILD_JOBS;
    else process.env.IDF_PY_BUILD_JOBS = original;
  });
  let output = '';
  const service = new FirmwareService({
    sourceDir: source,
    onOutput: (text) => {
      output += text;
    },
  });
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
  const progress: import('../src/contracts.cjs').Progress[] = [];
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
  const progress: import('../src/contracts.cjs').Progress[] = [];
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

test(
  'failed tools preparation includes the stage, sudo output, CLI error and terminal fallback',
  posixOnly,
  async (t) => {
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
    assert.ok(result.diagnostics);
    assert.match(result.diagnostics[0].message, /Сбой на этапе «Системные зависимости»/);
    assert.ok(result.diagnostics.some(({ message }) => message.startsWith('sudo:')));
    assert.ok(
      result.diagnostics.some(({ message }) => message.includes('Не удалось установить пакеты')),
    );
    assert.match(result.diagnostics.at(-1)!.message, /\.\/install\.sh firmware tools/);
  },
);

test(
  'cancelled tools preparation does not report failure diagnostics or pretend to complete stages',
  { timeout: 20000 },
  async (t) => {
    const source = await fixture(
      t,
      'printf "[>] [..................] 0/5  Системные зависимости\\n"\nsleep 30',
      'Write-Output "[>] [..................] 0/5  Системные зависимости"\nStart-Sleep -Seconds 30\n',
    );
    const { resolve: started, promise: ready } = Promise.withResolvers<void>();
    const progress: import('../src/contracts.cjs').Progress[] = [];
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
    assert.equal(progress.at(-1)!.completed, 0);
  },
);

/** @brief Prepare build directories for cleanup boundary and cancellation checks. */
async function cleanFixture(
  t: import('node:test').TestContext,
  onProgress: import('../src/contracts.cjs').ProgressHandler = () => {},
) {
  const source = await fixture(
    t,
    'printf "%s\\n%s\\n" "$FCPLCN_BASE_BUILD_DIR" "${CCACHE_DISABLE:-}"\n' + '[ ! -f fail-build ]',
    'Write-Output $env:FCPLCN_BASE_BUILD_DIR\n' +
      'Write-Output ([string]$env:CCACHE_DISABLE)\n' +
      'if (Test-Path -LiteralPath (Join-Path $SourceDir "fail-build")) { exit 1 }\n' +
      'exit 0\n',
  );
  let output = '';
  const service = new FirmwareService({
    sourceDir: source,
    onProgress,
    onOutput: (text) => {
      output += text;
    },
  });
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
  const progress: import('../src/contracts.cjs').Progress[] = [];
  const { source, service, operation, build } = await cleanFixture(t, (event) =>
    progress.push(event),
  );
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
  ])
    await writeFile(file, contents);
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
  assert.deepEqual(progress[0], {
    phase: 'clean',
    label: 'Очистка каталога сборки',
    detail: 'Подсчёт файлов…',
  });
  assert.deepEqual(progress.at(-1), {
    phase: 'clean',
    label: 'Очистка каталога сборки',
    completed: 7,
    total: 7,
    detail: 'universal',
  });
  assert.ok(
    progress.some(
      (event) =>
        event.completed !== undefined &&
        event.completed > 0 &&
        event.completed < 7 &&
        event.detail?.endsWith('main.cpp.obj'),
    ),
  );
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
  await writeFile(
    path.join(source, 'config', 'firmware-profiles.json'),
    JSON.stringify({
      '../source': 'unsafe',
      universal: 'Универсальная',
    }),
  );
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
  const progress: import('../src/contracts.cjs').Progress[] = [];
  const { source, service, operation, build, executeBuild } = await cleanFixture(t, (event) =>
    progress.push(event),
  );
  assert.equal((await service.execute('clean', operation)).ok, true);
  assert.equal(progress.at(-1)!.completed, 0);
  assert.equal(progress.at(-1)!.total, 0);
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
