'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(method, ...args) {
  const result = await ipcRenderer.invoke('home:' + method, ...args);
  if (!result.ok) throw { message: result.message, code: result.code, status: result.status };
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
  loginHint: () => invoke('login-hint'),
  restoreSession: () => invoke('restore-session'),
  setRestore: (enabled) => invoke('set-restore', enabled),
  forgetLogin: () => invoke('forget-login'),
  login: (credentials) => invoke('login', credentials),
  invitation: (origin, token) => invoke('invitation', origin, token),
  enroll: (input) => invoke('enroll', input),
  discoverLocalHubs: () => invoke('local-discover'),
  openLocalHub: (address, destination) => invoke('local-open', address, destination),
  openMonitor: (options) => invoke('open-monitor', options),
  monitorContext: () => invoke('monitor-context'),
  moveMonitor: (id) => invoke('move-monitor', id),
  onMonitorClose(handler) {
    const listener = () => handler();
    ipcRenderer.on('home:monitor-close', listener);
    return () => ipcRenderer.off('home:monitor-close', listener);
  },
  settings: () => invoke('shell-settings'),
  saveReport: (homeId, rows) => invoke('save-report', homeId, rows),
  savePlcBackup: (homeId, deviceId) => invoke('save-plc-backup', homeId, deviceId),
  saveSettings: (value) => invoke('shell-save', value),
  onShell(handler) {
    const listener = (_event, data) => handler(data);
    ipcRenderer.on('home:shell', listener);
    return () => ipcRenderer.off('home:shell', listener);
  },
  logout: () => invoke('logout'),
  homes: () => invoke('homes'),
  refreshAccount: () => invoke('refreshAccount'),
  setIllustration: (homeId, illustration) => invoke('setIllustration', homeId, illustration),
  tileLayout: (homeId) => invoke('tileLayout', homeId),
  saveTileLayout: (homeId, layout) => invoke('saveTileLayout', homeId, layout),
  tilePosition: (homeId) => invoke('tilePosition', homeId),
  setTilePosition: (homeId, position) => invoke('setTilePosition', homeId, position),
  snapshot: (homeId) => invoke('snapshot', homeId),
  portal: (id, homeId, scope, route, method, body) =>
    invoke('portal', id, homeId, scope, route, method, body),
  cancelPortal: (id) => invoke('cancel-portal', id),
  onUploadProgress: (handler) => {
    const listener = (_event, data) => handler(data);
    ipcRenderer.on('home:upload-progress', listener);
    return () => ipcRenderer.off('home:upload-progress', listener);
  },
  camera: (id, homeId, route, method, body) => invoke('camera', id, homeId, route, method, body),
  cancelCamera: (id) => invoke('cancel-camera', id),
  saveRecording: (homeId, route) => invoke('save-recording', homeId, route),
  command: (homeId, action) => invoke('command', homeId, action),
  users: () => invoke('users'),
  events: (homeId) => invoke('events', homeId),
  history: (homeId, deviceId, hours) => invoke('history', homeId, deviceId, hours),
});
