/**
 * @file interrupted-writes.ts
 * @brief Reclaim incomplete atomic writes after a power loss, before starting hub writers.
 */
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { HubConfig } from './config.js';
import { log } from '../shared/node/service-log.js';

const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const temporary = new RegExp(
  '^(?:(?:devices|cameras|camera-monitor|cloud|telegram|scenes|house-security|plc-visibility|leak-protection-plcs)\\.json|scheduler\\.json\\.\\d+)\\.' +
    uuid +
    '\\.tmp$',
);
const next = /^(credentials|sessions|pult|tile-layout)\.json\.next-[a-f0-9]{12}$/;
const broker = /^\.passwords\.[0-9a-f]{24}$/;
const marker = new RegExp('^state\\.json\\.' + uuid + '$');

/** @brief Remove abandoned temporary files from one managed directory. */
async function clean(directory: string, matches: (name: string) => boolean) {
  try {
    if (!(await lstat(directory)).isDirectory()) return;
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (!file.isFile() || !matches(file.name)) continue;
      const path = join(directory, file.name);
      const info = await lstat(path);
      if (info.nlink === 1 && info.isFile() && Date.now() - info.mtimeMs > 3600_000)
        await unlink(path);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      log.warn('HUB', 'Не удалось очистить временные файлы настроек');
  }
}

/** @brief Clean up interrupted writes during hub startup. */
export async function cleanInterruptedWrites({
  dataDir,
  mqttAuthDirectory,
  mode,
}: Pick<HubConfig, 'dataDir' | 'mqttAuthDirectory' | 'mode'>) {
  await clean(dataDir, (name) => temporary.test(name) || next.test(name));
  await clean(join(dataDir, '.portable'), (name) => marker.test(name));
  const directory = mode === 'demo' ? dataDir : mqttAuthDirectory;
  if (directory) await clean(directory, (name) => broker.test(name));
}
