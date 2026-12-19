'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(method, ...args) {
  const result = await ipcRenderer.invoke('home:' + method, ...args);
  if (!result.ok) throw { message: result.message, code: result.code };
  return result.data;
}

function argument(name) {
  const prefix = '--home-' + name + '=';
  return JSON.parse(process.argv.find((arg) => arg.startsWith(prefix)).slice(prefix.length));
}
contextBridge.exposeInMainWorld('homeCloud', {
  product: argument('product'),
  illustrations: argument('illustrations'),
  config: argument('config'),
  ready: () => invoke('ready'),
  checkUpdate: () => invoke('check-update'),
  startUpdate: (version) => invoke('start-update', version),
  cancelUpdate: () => invoke('cancel-update'),
  onUpdateProgress: (handler) => {
    const listener = (_event, data) => handler(data);
    ipcRenderer.on('home:update-progress', listener);
    return () => ipcRenderer.off('home:update-progress', listener);
  },
  login: (credentials) => invoke('login', credentials),
  logout: () => invoke('logout'),
  homes: () => invoke('homes'),
  refreshAccount: () => invoke('refreshAccount'),
  setIllustration: (homeId, illustration) => invoke('setIllustration', homeId, illustration),
  tileLayout: (homeId) => invoke('tileLayout', homeId),
  saveTileLayout: (homeId, layout) => invoke('saveTileLayout', homeId, layout),
  tilePosition: (homeId) => invoke('tilePosition', homeId),
  setTilePosition: (homeId, position) => invoke('setTilePosition', homeId, position),
  snapshot: (homeId) => invoke('snapshot', homeId),
  command: (homeId, action) => invoke('command', homeId, action),
  users: () => invoke('users'),
  events: (homeId) => invoke('events', homeId),
  history: (homeId, deviceId, hours) => invoke('history', homeId, deviceId, hours),
});
