/**
 * @file identity.cts
 * @brief Home package and update identifiers.
 */
'use strict';

const metadata = require('../../config/product.json');

module.exports = {
  product: metadata.name + ' Home',
  executable: metadata.id + '-home',
  assetPrefix: metadata.name + '-Home',
  bundleIdentifier: 'net.' + metadata.id + '.home',
  workspacePrefix: metadata.id + '-home-update-',
};
