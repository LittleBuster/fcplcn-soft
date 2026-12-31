/**
 * @file project.cts
 * @brief Validation and per-user staging of FCPLCn firmware projects.
 */
'use strict';

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { asciiWindowsPath, windowsRoot } from './windows-paths.cjs';

/** @brief Validate the firmware project layout before activating it. */
async function checkProject(directory: string) {
  const root = path.resolve(directory);
  if (process.platform === 'win32' && !asciiWindowsPath(root))
    throw new Error('Для ESP-IDF выберите каталог исходников с ASCII-путём без пробелов.');
  for (const relative of [
    'config/product.json',
    'config/firmware-profiles.json',
    'firmware/CMakeLists.txt',
    'deploy/python/firmware.py',
    'tools/firmware/build-base',
    'install.sh',
  ]) {
    const file = await fs.stat(path.join(root, relative)).catch(() => undefined);
    if (!file?.isFile()) throw new Error('В выбранной папке отсутствуют исходники FCPLCn.');
  }
  return root;
}

/** @brief Select a persistent location for packaged firmware sources on this OS. */
function bundledRoot() {
  return process.platform === 'win32'
    ? path.join(windowsRoot(), 'project')
    : path.join(os.homedir(), 'esp', 'fcplcn', 'flasher');
}

/** @brief Reuse the matching content-addressed project or stage a fresh copy. */
async function bundledProject(resources: string, root = bundledRoot()) {
  const source = path.join(resources, 'project');
  const id = (await fs.readFile(path.join(source, 'source-id.txt'), 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Неверная версия комплекта исходников FCPLCn.');
  const destination = path.join(root, id.slice(0, 24));
  const currentId = await fs
    .readFile(path.join(destination, 'source-id.txt'), 'utf8')
    .catch(() => null);
  if (currentId?.trim() === id) return checkProject(destination);
  if (currentId !== null) throw new Error('Каталог исходников занят другой версией проекта.');
  await fs.mkdir(root, { recursive: true });
  const stage = await fs.mkdtemp(path.join(root, '.source-'));
  try {
    const prepared = path.join(stage, 'project');
    await fs.cp(source, prepared, { recursive: true, errorOnExist: true, force: false });
    await checkProject(prepared);
    await fs.rename(prepared, destination);
    return destination;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

export { checkProject, bundledProject, bundledRoot };
