/**
 * @file windows-paths.cts
 * @brief Windows toolchain directories and native process arguments.
 */
'use strict';

import { win32 as path } from 'node:path';
import type { RunOptions } from './contracts.cjs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

/** @brief Check for an absolute ASCII path supported by ESP-IDF on Windows. */
function asciiWindowsPath(directory: unknown): directory is string {
  return (
    typeof directory === 'string' &&
    /^[A-Za-z]:\\[\x21-\x7e]*$/.test(directory) &&
    !/[<>"|?*]/.test(directory)
  );
}

/** @brief Choose a persistent ASCII directory even for a non-ASCII Windows user profile. */
function windowsRoot(environment = process.env, home = homedir()) {
  const override = environment.FCPLCN_WINDOWS_ROOT;
  if (override) {
    if (!asciiWindowsPath(override))
      throw new Error(
        'Для ESP-IDF задайте FCPLCN_WINDOWS_ROOT с абсолютным ASCII-путём без пробелов.',
      );
    return path.normalize(override);
  }
  const preferred =
    environment.LOCALAPPDATA && path.join(environment.LOCALAPPDATA, 'FCPLCn', 'Flasher');
  if (asciiWindowsPath(preferred)) return preferred;
  const identifier = createHash('sha256').update(home).digest('hex').slice(0, 12);
  return path.join(`${environment.SystemDrive || 'C:'}\\`, 'FCPLCn', identifier);
}

/** @brief Construct separate PowerShell arguments for the requested firmware operation. */
function windowsCommand(
  script: string,
  source: string,
  root: string,
  action: string,
  { profile, port, baud }: RunOptions,
  environment = process.env,
) {
  const executable = path.join(
    environment.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    '-Action',
    action,
    '-SourceDir',
    source,
    '-ToolsRoot',
    path.join(root, 'tools'),
  ];
  if (action !== 'tools') args.push('-Profile', profile!);
  if (action === 'flash') args.push('-Port', port!, '-Baud', String(baud));
  return { executable, args };
}

/** @brief Construct the process-tree termination command for a native PID. */
function windowsTaskkillCommand(pid: number, environment = process.env) {
  return {
    executable: path.join(environment.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
    args: ['/PID', String(pid), '/T', '/F'],
  };
}

export { asciiWindowsPath, windowsRoot, windowsCommand, windowsTaskkillCommand };
