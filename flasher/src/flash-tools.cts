/**
 * @file flash-tools.cts
 * @brief Discovery of managed Python tools for flashing ready-made binaries.
 */
'use strict';

import { constants } from 'node:fs';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { bundledRoot } from './project.cjs';

const modules: Record<string, string> = { esptool: 'esptool', pyserial: 'serial' };
const read = (root: string, file: string) =>
  readFile(path.join(root, file), 'utf8').catch(() => '');
const lockFile = 'tools/esp/requirements.lock.txt';

// Inspect the venv without executing code from a saved checkout at startup.
/** @brief Check the Python interpreter and installed esptool and pyserial modules. */
async function inspectEnvironment(
  source: string,
  lock: string,
): Promise<{ python?: string; missing: string[] }> {
  const venv = path.join(source, 'tools/esp/.venv');
  const windows = process.platform === 'win32';
  const python = path.join(venv, windows ? 'Scripts/python.exe' : 'bin/python');
  const names = Object.keys(modules);
  try {
    await access(python, constants.X_OK);
  } catch {
    return { missing: names };
  }

  const lib = path.join(venv, windows ? 'Lib' : 'lib');
  const versions = windows
    ? ['']
    : (await readdir(lib).catch(() => [])).filter((name) => /^python3\.\d+t?$/.test(name));
  let missing = names;
  for (const version of versions) {
    const packages = path.join(lib, version, 'site-packages');
    const files = await readdir(packages).catch((): string[] => []);
    const absent = [];
    for (const name of names) {
      const pin = lock.match(new RegExp(`^${name}==([\\d.]+)`, 'm'))?.[1];
      const entry = path.join(packages, modules[name], '__init__.py');
      if (
        (pin && !files.includes(`${name}-${pin}.dist-info`)) ||
        !(await stat(entry).catch(() => null))?.isFile()
      )
        absent.push(name);
    }
    if (!absent.length) return { python, missing: [] };
    if (absent.length < missing.length) missing = absent;
  }
  return { missing };
}

/** @brief Identify a managed source bundle by its source identifier. */
async function isBundle(source: string) {
  const id = (await read(source, 'source-id.txt')).trim();
  return /^[a-f0-9]{64}$/.test(id) && id.slice(0, 24) === path.basename(source);
}

/** @brief Prefer current tools and only reuse another bundle with matching requirements. */
async function flashTools(source: string, root = bundledRoot()) {
  const lock = await read(source, lockFile);
  const local = await inspectEnvironment(source, lock);
  // Source builds use their own CLI and venv. Only a standalone .bin can
  // reuse the matching tools of a previous managed firmware bundle.
  if (!local.python && lock && path.dirname(source) === root && (await isBundle(source))) {
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name)) continue;
      const previous = path.join(root, entry.name);
      if (
        previous === source ||
        !(await isBundle(previous)) ||
        (await read(previous, lockFile)) !== lock
      )
        continue;
      const binary = await inspectEnvironment(previous, lock);
      if (binary.python) return { local, binary };
    }
  }
  return { local, binary: local };
}

export { flashTools };
