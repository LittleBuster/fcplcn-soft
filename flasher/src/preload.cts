/**
 * @file preload.cts
 * @brief Isolated Electron bridge between the renderer and privileged Flasher operations.
 */
'use strict';

import { contextBridge, ipcRenderer } from 'electron';

import type { FlasherApi, SerialState } from './contracts.cjs';
/** @brief Forward only the payload to the renderer and return an unsubscribe function. */
function listen<T>(channel: string, callback: (value: T) => void) {
  const listener = (_event: Electron.IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Bind keystrokes to the handle the user saw when typing, even if the device
// is reopened at the same path before the main process receives the IPC.
let serialSessionId: number | null = null;
listen('flasher:serial-state', (state: SerialState) => {
  serialSessionId = state.sessionId ?? null;
});

const api: FlasherApi = {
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
  serialOpen: (port, baud, identity) =>
    ipcRenderer.invoke('flasher:serial-open', port, baud, identity),
  serialClose: () => ipcRenderer.invoke('flasher:serial-close'),
  serialSend: (text, ending) =>
    ipcRenderer.invoke('flasher:serial-send', text, ending, serialSessionId),
  copy: (text) => ipcRenderer.invoke('flasher:copy', text),
  onOutput: (callback) => listen('flasher:output', callback),
  onProgress: (callback) => listen('flasher:progress', callback),
  onUpdateProgress: (callback) => listen('flasher:update-progress', callback),
  onOperation: (callback) => listen('flasher:operation', callback),
  onSerialData: (callback) => listen('flasher:serial-data', callback),
  onSerialState: (callback) => listen('flasher:serial-state', callback),
  onFlashed: (callback) => listen('flasher:flashed', callback),
};
contextBridge.exposeInMainWorld('fcplcn', api);
