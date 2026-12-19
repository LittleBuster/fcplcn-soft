'use strict';

const { existsSync } = require('node:fs');
const { join } = require('node:path');
const metadata = existsSync(join(__dirname, '..', 'product.json'))
  ? require('../product.json')
  : require('../../config/product.json');

module.exports = {
  product: metadata.name + ' Home',
  executable: metadata.id + '-home',
  assetPrefix: metadata.name + '-Home',
  bundleIdentifier: 'net.' + metadata.id + '.home',
  workspacePrefix: metadata.id + '-home-update-',
};
