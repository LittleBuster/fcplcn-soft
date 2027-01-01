/**
 * @file build-log.test.cts
 * @brief Tests for build progress parsing, compiler diagnostics and sequential retry.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test: typeof import('node:test') = require('node:test');
const {
  BuildLogParser,
  ToolsLogParser,
}: typeof import('../src/build-log.cjs') = require('../.build/src/build-log.cjs');

/** @brief Capture progress events from a parser under test. */
function fixture() {
  const progress: import('../src/contracts.cjs').Progress[] = [];
  const parser = new BuildLogParser((value) => progress.push(value));
  parser.start();
  return { parser, progress };
}

test('real Ninja counters survive split chunks, carriage returns and a nested bootloader build', () => {
  const { parser, progress } = fixture();
  parser.accept('Activating ESP-IDF 6.1\nRunning cm');
  parser.accept(
    'ake in directory /tmp/build\r\n-- Configuring done\nNOTE: [1/8] ESP-IDF dependency\n',
  );
  parser.accept('\x1b[32m[1/3');
  parser.accept("] Generating assets\x1b[0m\r[2/3] Performing build step for 'bootloader'\n");
  parser.accept(
    '[1/3] Building bootloader object\n[2/3] Linking bootloader\n[3/3] Generating bootloader image\n',
  );
  parser.accept('[3/3] Generating binary image\nProject build complete. To flash, run:\n');
  parser.accept('Executing action: all (aliases: build)\n[1/4] Checking assembly\n');
  parser.accept('Executing action: merge-bin\nFCPLCn firmware bundle: /tmp/dist');
  parser.finish();

  assert.deepEqual(
    [...new Set(progress.map(({ phase }) => phase))],
    ['prepare', 'configure', 'compile', 'package'],
  );
  const compile = progress.filter(({ phase }) => phase === 'compile');
  assert.deepEqual(
    compile.map(({ completed, total }) => [completed, total]),
    [
      [1, 3],
      [2, 3],
      [2, 3],
      [2, 3],
      [2, 3],
      [3, 3],
    ],
  );
  assert.match(compile[2].detail!, /Загрузчик 1\/3/);
  assert.match(compile[4].detail!, /Загрузчик 3\/3/);
  assert.ok(
    progress.filter(({ phase }) => phase !== 'compile').every(({ total }) => total === undefined),
  );
  assert.equal(progress.at(-1)!.detail, 'FCPLCn firmware bundle: /tmp/dist');
});

test('a cached Ninja run and the packaging stage stay indeterminate', () => {
  const { parser, progress } = fixture();
  parser.accept('Running ninja in directory /tmp/build\nninja: no work to do.\n');
  parser.accept('Executing action: merge-bin\n[1/1] Checking bootloader\n');
  parser.finish();
  assert.deepEqual(
    progress.map(({ phase }) => phase),
    ['prepare', 'compile', 'package'],
  );
  assert.ok(
    progress.every(({ completed, total }) => completed === undefined && total === undefined),
  );
});

test('GCC errors include exact source paths, line and optional column, with separated chunk buffers', () => {
  const { parser } = fixture();
  parser.accept('/tmp/Умный Дом/main.cpp:17:', 'stderr');
  parser.accept('[20/30] Building hardware_io.cpp.obj\n', 'stdout');
  parser.accept(
    '9: \x1b[31merror:\x1b[0m unexpected token\n/tmp/main.cpp:24: fatal error: missing.h\n',
    'stderr',
  );
  parser.accept('/tmp/main.cpp:33:1: warning: unused variable\n', 'stderr');
  parser.accept('/tmp/Умный Дом/main.cpp:17:9: error: unexpected token\n', 'stderr');
  assert.deepEqual(parser.diagnostics('failed'), [
    { file: '/tmp/Умный Дом/main.cpp', line: 17, column: 9, message: 'unexpected token' },
    { file: '/tmp/main.cpp', line: 24, message: 'missing.h' },
  ]);
});

test('CMake errors collect their explanatory body and optional source location', () => {
  const { parser } = fixture();
  parser.accept('CMake Error at /tmp/project/CMakeLists.txt:42 (message):\n', 'stderr');
  parser.accept('  Dependency file was not found.\n\n', 'stderr');
  parser.accept('-- Configuring incomplete, errors occurred!\n', 'stdout');
  parser.accept(
    '  Install the component and try again.\nCall Stack (most recent call first):\n',
    'stderr',
  );
  parser.accept(
    'CMake Error in /tmp/project/main/CMakeLists.txt:\n  Invalid include directory.\n',
    'stderr',
  );
  parser.accept('CMake Error: The compiler is missing.', 'stderr');
  assert.deepEqual(parser.diagnostics('failed'), [
    {
      file: '/tmp/project/CMakeLists.txt',
      line: 42,
      message: 'Dependency file was not found.\nInstall the component and try again.',
    },
    { file: '/tmp/project/main/CMakeLists.txt', message: 'Invalid include directory.' },
    { message: 'The compiler is missing.' },
  ]);
});

test('linker reports identify references, object files and memory errors without excess summaries', () => {
  const { parser } = fixture();
  parser.accept(
    '/opt/esp/bin/xtensa-esp32s3-elf-ld: libapp.a(foo.cpp.obj): in function foo:\n' +
      "/tmp/main.cpp:54:(.text.foo+0x02): undefined reference to `gpio_start'\n" +
      "/opt/esp/bin/xtensa-esp32s3-elf-ld: foo.cpp.obj:(.text): multiple definition of `foo'\n" +
      "/opt/esp/bin/xtensa-esp32s3-elf-ld: region `iram0_0_seg' overflowed by 128 bytes\n" +
      'collect2: error: ld returned 1 exit status\n',
  );
  assert.deepEqual(parser.diagnostics('failed'), [
    { file: '/tmp/main.cpp', line: 54, message: "undefined reference to `gpio_start'" },
    { file: 'foo.cpp.obj', message: "multiple definition of `foo'" },
    { message: "region `iram0_0_seg' overflowed by 128 bytes" },
  ]);
});

test('unclassified failures retain the most recent build context', () => {
  const { parser } = fixture();
  parser.accept('[1/5] Building app\nToolchain refused to proceed\nExecutable not found\n');
  assert.deepEqual(parser.diagnostics('Операция завершилась с кодом 1.'), [
    {
      message:
        'Операция завершилась с кодом 1.\nToolchain refused to proceed\nExecutable not found',
    },
  ]);
});

test('a sequential retry resets progress, keeps its one-thread mode and can finish successfully', () => {
  const { parser, progress } = fixture();
  parser.accept('FCPLCn build jobs: 8\nRunning cmake in directory /tmp/build\n');
  parser.accept(
    "[5/10] Performing build step for 'bootloader'\n[1/3] Building bootloader object\n",
  );
  parser.accept('/tmp/first.cpp:3: error: failed in parallel\nFCPLCn build re');
  parser.accept('try: 1\nFCPLCn build jobs: 1\n[1/2] Building CXX object second.');
  parser.accept('cpp.obj\n[2/2] Linking application\nProject build complete. To flash, run:\n');
  parser.finish();

  const first = progress.filter(({ jobs, retry }) => jobs === 8 && !retry);
  assert.deepEqual(
    first.map(({ phase }) => phase),
    ['prepare', 'configure', 'compile', 'compile'],
  );
  assert.match(first.at(-1)!.detail!, /Загрузчик 1\/3/);
  const sequential = progress.filter(({ retry }) => retry);
  assert.deepEqual(sequential[0], {
    phase: 'prepare',
    label: 'Подготовка ESP-IDF',
    jobs: 1,
    retry: true,
  });
  assert.ok(sequential.every(({ jobs }) => jobs === 1));
  const compiled = sequential.filter(({ phase }) => phase === 'compile');
  assert.deepEqual(
    compiled.map(({ completed, total }) => [completed, total]),
    [
      [1, 2],
      [2, 2],
    ],
  );
  assert.equal(compiled[0].detail, 'Building CXX object second.cpp.obj');
  assert.equal(sequential.at(-1)!.phase, 'package');
  assert.equal(parser.errors.length, 0);
});

test('retry diagnostics prefer the sequential attempt and flush a pending first-attempt CMake error', () => {
  const { parser } = fixture();
  parser.accept(
    'FCPLCn build jobs: 4\nCMake Error at /tmp/first/CMakeLists.txt:3 (message):\n  First attempt failed.\n',
  );
  parser.accept('FCPLCn build retry: 1\nFCPLCn build jobs: 1\n/tmp/second.cpp:42:');
  parser.accept('7: error: sequential compiler failed\n');
  assert.deepEqual(parser.diagnostics('failed'), [
    { file: '/tmp/second.cpp', line: 42, column: 7, message: 'sequential compiler failed' },
  ]);
  assert.deepEqual(parser.firstAttemptErrors, [
    { file: '/tmp/first/CMakeLists.txt', line: 3, message: 'First attempt failed.' },
  ]);
});

test('a retry without specific diagnostics falls back to the first-attempt compiler error', () => {
  const { parser } = fixture();
  parser.accept('FCPLCn build jobs: 8\n/tmp/failed.cpp:18: fatal error: missing.h\n');
  parser.accept('FCPLCn build retry: 1\nFCPLCn build jobs: 1\nNinja failed with exit code 1.\n');
  assert.deepEqual(parser.diagnostics('failed'), [
    { file: '/tmp/failed.cpp', line: 18, message: 'missing.h' },
  ]);
});

test('generic failures prefer the retry context over earlier unclassified output', () => {
  const { parser } = fixture();
  parser.accept('FCPLCn build jobs: 8\nParallel process stopped.\n');
  parser.accept('FCPLCn build retry: 1\nFCPLCn build jobs: 1\nSequential process stopped.\n');
  assert.deepEqual(parser.diagnostics('failed'), [
    { message: 'failed\nSequential process stopped.' },
  ]);
});

test('tools preparation counts only confirmed CLI stages and preserves note details', () => {
  const progress: import('../src/contracts.cjs').Progress[] = [];
  const parser = new ToolsLogParser((value) => progress.push(value));
  parser.start();
  const stages = [
    'Системные зависимости для сборки ПЛК',
    'Исходники ESP-IDF v6.1',
    'Компилятор и Python-окружение ESP32-S3',
    'Инструменты прошивки по USB',
    'Проверка готовности инструментов ПЛК',
  ];
  const output = stages
    .map(
      (title, i) =>
        `[>] [..................] ${i}/5  ${title}\r\n    · Проверяю зависимости\r\n[+] [===...............] ${i + 1}/5  ${title}\r\n`,
    )
    .join('');
  for (let offset = 0; offset < output.length; offset += 7) {
    parser.accept(output.slice(offset, offset + 7));
  }
  parser.finish();

  assert.deepEqual(progress[0], { phase: 'tools', label: 'Подготовка ESP-IDF' });
  assert.deepEqual(
    progress.slice(1).map(({ completed, total }) => [completed, total]),
    stages.flatMap((_, i) => [
      [i, 5],
      [i, 5],
      [i + 1, 5],
    ]),
  );
  assert.deepEqual(progress[2], {
    phase: 'tools',
    label: stages[0],
    completed: 0,
    total: 5,
    detail: 'Проверяю зависимости',
  });
  assert.deepEqual(progress.at(-1), {
    phase: 'tools',
    label: stages[4],
    completed: 5,
    total: 5,
    detail: 'Этап завершён',
  });
  assert.equal(parser.errors.length, 0);
});

test('tools diagnostics preserve the failure stage and final CLI message when stderr arrives first', () => {
  const progress: import('../src/contracts.cjs').Progress[] = [];
  const parser = new ToolsLogParser((value) => progress.push(value));
  parser.start();
  parser.accept(
    'fatal: repository unavailable\n[!] [===...............] 1/5  Сбой на этапе «Исходники ESP-IDF v6.1».\n' +
      'FCPLCn: Не удалось подготовить исходники ESP-IDF.\n',
    'stderr',
  );
  parser.accept(
    '[>] [..................] 0/5  Системные зависимости для сборки ПЛК\n' +
      '[+] [===...............] 1/5  Системные зависимости для сборки ПЛК\n' +
      '[>] [===...............] 1/5  Исходники ESP-IDF v6.1\n    · Загружаю ESP-IDF.\n',
    'stdout',
  );
  assert.deepEqual(progress.at(-1), {
    phase: 'tools',
    label: 'Исходники ESP-IDF v6.1',
    completed: 1,
    total: 5,
    detail: 'Сбой на этапе «Исходники ESP-IDF v6.1».',
  });
  assert.deepEqual(parser.diagnostics('Подготовьте инструменты в терминале.'), [
    { message: 'Сбой на этапе «Исходники ESP-IDF v6.1».' },
    { message: 'fatal: repository unavailable' },
    { message: 'FCPLCn: Не удалось подготовить исходники ESP-IDF.' },
    { message: 'Подготовьте инструменты в терминале.' },
  ]);
});
