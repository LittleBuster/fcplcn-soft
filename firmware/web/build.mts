/**
 * @file build.mts
 * @brief Compile PLC browser assets for the firmware, Home, hub and simulator.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** @brief Keep public URLs and the firmware cache manifest independent of the source language. */
export function readAsset(directory: string, filename: string): Buffer {
  const file = join(directory, filename);
  // Both pages serve one stylesheet. Home imports its own picker theme directly.
  if (filename === 'style.css' || filename === 'setup.css') {
    const entry = filename === 'style.css' ? 'app.ts' : 'setup.ts';
    if (existsSync(join(directory, entry)))
      return Buffer.concat([
        readFileSync(file),
        Buffer.from('\n'),
        readFileSync(join(directory, '../web/modules/select.css')),
      ]);
  }
  if (!file.endsWith('.js')) return readFileSync(file);
  const source = file.slice(0, -3) + '.ts';
  if (!existsSync(source)) return readFileSync(file);
  let script = stripTypeScriptTypes(readFileSync(source, 'utf8'));
  // First boot serves only /setup.js. Inline the dependency-free menu in that module.
  if (filename === 'setup.js')
    script = script.replace(
      /import\s*\{\s*installSelectMenus\s*\}\s*from\s*['"]\.\.\/web\/modules\/select\.ts['"];?/,
      () => readAsset(join(directory, '../web'), 'modules/select.js').toString('utf8'),
    );
  return Buffer.from(script.replace(/(from\s*['"]\.[^'"]+)\.ts(['"])/g, '$1.js$2'));
}

/** @brief Compile listed scripts and copy static assets to a staging directory. */
function build(source: string, destination: string, files: string[]) {
  for (const file of files) {
    if (!/^[\w./-]+$/.test(file) || file.startsWith('/') || file.includes('..'))
      throw new Error('Invalid web asset path');
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readAsset(source, file));
  }
}

/** @brief Stage the service page and the assets in its public manifest. */
export function buildWeb(source: string, destination: string) {
  const files: string[] = JSON.parse(readFileSync(join(source, 'assets.json'), 'utf8'));
  build(source, destination, ['assets.json', ...files]);
}

/** @brief Stage the isolated first-boot login and board selection pages. */
export function buildSetup(source: string, destination: string) {
  build(source, destination, ['setup.js', 'login.html', 'board.html', 'setup.css']);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  if (!target) throw new Error('Usage: node firmware/web/build.mts <output directory>');
  buildWeb(import.meta.dirname, resolve(target, 'web'));
  buildSetup(join(import.meta.dirname, '../setup_web'), resolve(target, 'setup_web'));
}
