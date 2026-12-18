'use strict';

const path = require('node:path').win32;
const { homedir } = require('node:os');
const { createHash } = require('node:crypto');

function asciiWindowsPath(directory) {
  return typeof directory === 'string' && /^[A-Za-z]:\\[\x21-\x7e]*$/.test(directory) &&
    !/[<>"|?*]/.test(directory);
}

function windowsRoot(environment = process.env, home = homedir()) {
  const override = environment.FCPLCN_WINDOWS_ROOT;
  if (override) {
    if (!asciiWindowsPath(override))
      throw new Error('Для ESP-IDF задайте FCPLCN_WINDOWS_ROOT с абсолютным ASCII-путём без пробелов.');
    return path.normalize(override);
  }
  const preferred = environment.LOCALAPPDATA && path.join(environment.LOCALAPPDATA, 'FCPLCn', 'Flasher');
  if (asciiWindowsPath(preferred)) return preferred;
  const identifier = createHash('sha256').update(home).digest('hex').slice(0, 12);
  return path.join(`${environment.SystemDrive || 'C:'}\\`, 'FCPLCn', identifier);
}

function windowsCommand(script, source, root, action, { profile, port, baud }, environment = process.env) {
  const executable = path.join(environment.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Action', action, '-SourceDir', source, '-ToolsRoot', path.join(root, 'tools')];
  if (action !== 'tools') args.push('-Profile', profile);
  if (action === 'flash') args.push('-Port', port, '-Baud', String(baud));
  return { executable, args };
}

function windowsTaskkillCommand(pid, environment = process.env) {
  return {
    executable: path.join(environment.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
    args: ['/PID', String(pid), '/T', '/F'],
  };
}

module.exports = { asciiWindowsPath, windowsRoot, windowsCommand, windowsTaskkillCommand };
