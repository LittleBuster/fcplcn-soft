/**
 * @file windows-paths.test.cts
 * @brief Tests for Windows toolchain paths, command arguments and process cancellation.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test: typeof import('node:test') = require('node:test');
const {
  asciiWindowsPath,
  windowsRoot,
  windowsCommand,
  windowsTaskkillCommand,
}: typeof import('../src/windows-paths.cjs') = require('../.build/src/windows-paths.cjs');

const home = 'C:\\Users\\sergey';
const local = 'C:\\Users\\sergey\\AppData\\Local';

test('persistent Windows toolchain paths are absolute ASCII on all user account names', () => {
  assert.equal(windowsRoot({ LOCALAPPDATA: local }, home), local + '\\FCPLCn\\Flasher');
  const fallback = windowsRoot({ LOCALAPPDATA: 'C:\\Users\\Сергей\\AppData\\Local' }, home);
  assert.match(fallback, /^C:\\FCPLCn\\[a-f0-9]{12}$/);
  assert.equal(windowsRoot({ LOCALAPPDATA: 'C:\\Users\\Name Surname' }, home), fallback);
  assert.notEqual(windowsRoot({}, 'C:\\Users\\bob'), fallback);
  assert.equal(windowsRoot({ FCPLCN_WINDOWS_ROOT: 'D:\\FCPLCn' }, home), 'D:\\FCPLCn');
  for (const badPath of ['D:relative', 'C:\\Invalid Name', 'C:\\Сергей', '\\\\Server\\data']) {
    assert.equal(asciiWindowsPath(badPath), false);
    assert.throws(() => windowsRoot({ FCPLCN_WINDOWS_ROOT: badPath }, home), /ASCII/);
  }
});

test('PowerShell receives separate native arguments for tools, build and verified COM flash', () => {
  const script = 'C:\\Users\\Sergey P\\AppData\\Local\\Temp\\resources\\windows\\firmware.ps1';
  const source = 'C:\\FCPLCn\\project';
  const root = 'C:\\FCPLCn';
  const common = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
  ];
  for (const [action, options, extra] of [
    ['tools', {}, []],
    ['build', { profile: 'universal' }, ['-Profile', 'universal']],
    [
      'flash',
      { profile: 'kincony-b16', port: 'COM14', baud: 460800 },
      ['-Profile', 'kincony-b16', '-Port', 'COM14', '-Baud', '460800'],
    ],
  ] as const) {
    const { executable, args } = windowsCommand(script, source, root, action, options, {
      SystemRoot: 'D:\\Windows',
    });
    assert.equal(executable, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(args, [
      ...common,
      '-Action',
      action,
      '-SourceDir',
      source,
      '-ToolsRoot',
      'C:\\FCPLCn\\tools',
      ...extra,
    ]);
  }
});

test('Windows cancellation targets the spawned PID and its descendants', () => {
  assert.deepEqual(windowsTaskkillCommand(3788, { SystemRoot: 'C:\\Windows' }), {
    executable: 'C:\\Windows\\System32\\taskkill.exe',
    args: ['/PID', '3788', '/T', '/F'],
  });
});
