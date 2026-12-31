/**
 * @file server.cts
 * @brief Start the loopback-only FCPLCn desktop simulator without accessing physical hardware.
 */
'use strict';

// Serve the shipped UI with the same isolated API fixture used by browser tests.
// This process never invokes ESP, Wi-Fi, Ethernet, MQTT, or system-clock tools.
const { createMock } = require('./service.cts');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const os: typeof import('node:os') = require('node:os');
const port = Number(process.env.FCPLCN_SIM_PORT || 4174);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid FCPLCN_SIM_PORT');
const statePath =
  process.env.FCPLCN_SIM_STATE_PATH ||
  path.join(os.homedir(), 'Library/Application Support/FCPLCn/simulator-state.json');
const saved = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null;
const boardId = saved?.version === 1 ? saved.sockets?.boardId : saved?.boardId;
const { server } = createMock({ interactive: true, statePath, boardId });
server.on('error', (error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log(`FCPLCn simulator: http://127.0.0.1:${port}`);
  console.log(
    'Login: admin; password: empty. Network/account settings remain in RAM for this process.',
  );
  console.log(`Controller settings/states persist in: ${statePath}`);
  console.log(`PID: ${process.pid}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
