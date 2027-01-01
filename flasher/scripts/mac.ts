/**
 * @file mac.ts
 * @brief Apply the shared FCPLCn Finder window layout to the Flasher DMG.
 */
'use strict';
export type {};

const path: typeof import('node:path') = require('node:path');
const {
  build,
}: {
  build: import('electron-builder').Configuration & { productName: string };
} = require('../package.json');
const diskImage: (
  root: string,
  product: string,
) => import('electron-builder').DmgOptions = require('../../tools/release/dmg/config.cts');

module.exports = {
  ...build,
  dmg: diskImage(path.resolve(__dirname, '..'), build.productName),
};
