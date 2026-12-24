'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function listen(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Bind keystrokes to the handle the user saw when typing, even if the device
// is reopened at the same path before the main process receives the IPC.
let serialSessionId = null;
listen('flasher:serial-state', (state) => {
  serialSessionId = state.sessionId;
});

contextBridge.exposeInMainWorld('fcplcn', {
  info: () => ipcRenderer.invoke('flasher:info'),
  ports: () => ipcRenderer.invoke('flasher:ports'),
  chooseSource: () => ipcRenderer.invoke('flasher:source'),
  chooseBinary: () => ipcRenderer.invoke('flasher:binary'),
  run: (action, options) => ipcRenderer.invoke('flasher:run', action, options),
  stop: () => ipcRenderer.invoke('flasher:stop'),
  updateCheck: () => ipcRenderer.invoke('flasher:update-check'),
  updateStart: () => ipcRenderer.invoke('flasher:update-start'),
  updateCancel: () => ipcRenderer.invoke('flasher:update-cancel'),
  rendererReady: () => ipcRenderer.invoke('flasher:renderer-ready'),
  serialOpen: (port, baud) => ipcRenderer.invoke('flasher:serial-open', port, baud),
  serialClose: () => ipcRenderer.invoke('flasher:serial-close'),
  serialSend: (text, ending) => ipcRenderer.invoke('flasher:serial-send', text, ending, serialSessionId),
  copy: (text) => ipcRenderer.invoke('flasher:copy', text),
  onOutput: (callback) => listen('flasher:output', callback),
  onProgress: (callback) => listen('flasher:progress', callback),
  onUpdateProgress: (callback) => listen('flasher:update-progress', callback),
  onOperation: (callback) => listen('flasher:operation', callback),
  onSerialData: (callback) => listen('flasher:serial-data', callback),
  onSerialState: (callback) => listen('flasher:serial-state', callback),
  onFlashed: (callback) => listen('flasher:flashed', callback),
});
