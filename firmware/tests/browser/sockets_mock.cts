/**
 * @file sockets_mock.cts
 * @brief Keep the socket-only fixture entry point backed by the shared controller model.
 */
'use strict';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

// Compatibility for tools that imported the original single-module fixture.
const { createControllersMock } = require('../../simulator/controllers_mock.cts');
module.exports = {
  createSocketsMock: (options: Fixture) => createControllersMock(options).modules.sockets,
};
