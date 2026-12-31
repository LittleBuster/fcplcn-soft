/**
 * @file config.cts
 * @brief Configure the Home and Flasher Finder windows with matching Retina artwork.
 */
'use strict';

const { execFileSync }: typeof import('node:child_process') = require('node:child_process');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const { name } = require('../../../config/product.json');

/** @brief Generate matching 1× and 2× backgrounds and position the app and Applications alias. */
module.exports = function diskImage(root: string, product: string) {
  const output = path.join(root, '.build', 'dmg');
  fs.mkdirSync(output, { recursive: true });
  execFileSync(
    '/usr/bin/swift',
    [path.join(__dirname, 'background.swift'), output, name, product],
    {
      stdio: 'inherit',
    },
  );
  return {
    background: path.join(output, 'background.png'),
    writeUpdateInfo: false,
    iconSize: 120,
    iconTextSize: 13,
    contents: [
      { type: 'file', x: 155, y: 224 },
      { type: 'link', path: '/Applications', x: 505, y: 224 },
    ],
  };
};
