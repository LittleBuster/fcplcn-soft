/**
 * @file icon.cts
 * @brief Native launcher icon generation.
 */
'use strict';

const { readFile, writeFile }: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const { initWasm, Resvg }: typeof import('@resvg/resvg-wasm') = require('@resvg/resvg-wasm');

/** @brief Rasterize the Home launcher artwork for packaging. */
async function renderIcon() {
  const icon = path.resolve(__dirname, '../assets/icon');
  await initWasm(readFile(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));
  const art = new Resvg(await readFile(icon + '.svg'), { fitTo: { mode: 'width', value: 1024 } });
  const image = art.render();
  await writeFile(icon + '.png', image.asPng());
  image.free();
  art.free();
}

if (require.main === module) renderIcon();
module.exports = renderIcon;
