/**
 * @file preload.cts
 * @brief Isolated IPC bridge exposed to Home views.
 */
'use strict';
import type {
  ThermostatPoint,
  People,
  Account,
  Monitor,
  Dashboard,
  Home,
  User,
  History,
  Progress,
  TileLayout,
  WireObject,
} from './model.js';

const { contextBridge, ipcRenderer }: typeof import('electron') = require('electron');

/** @brief Unwrap the main process response and propagate user-facing errors. */
async function invoke<T = WireObject>(method: string, ...args: unknown[]): Promise<T> {
  const result = await ipcRenderer.invoke('home:' + method, ...args);
  if (!result.ok) throw { message: result.message, code: result.code, status: result.status };
  return result.data;
}

/** @brief Convert supported renderer values into transferable arguments. */
function argument(name: string) {
  const prefix = '--home-' + name + '=';
  return JSON.parse(process.argv.find((arg) => arg.startsWith(prefix))!.slice(prefix.length));
}
const homeCloud = {
  product: argument('product') as { name: string; fullName: string },
  illustrations: argument('illustrations') as Record<string, string>,
  config: argument('config') as { version: string; preview: boolean; packaged: boolean },
  ready: () => invoke('ready'),
  checkUpdate: () => invoke('check-update'),
  startUpdate: (version: string) => invoke('start-update', version),
  cancelUpdate: () => invoke('cancel-update'),
  onUpdateProgress: (handler: (data: Progress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: Progress) => handler(data);
    ipcRenderer.on('home:update-progress', listener);
    return () => ipcRenderer.off('home:update-progress', listener);
  },
  loginHint: () => invoke<WireObject>('login-hint'),
  restoreSession: () => invoke<Account | null>('restore-session'),
  setRestore: (enabled: boolean) => invoke('set-restore', enabled),
  forgetLogin: () => invoke('forget-login'),
  login: (credentials: unknown) => invoke<Account>('login', credentials),
  invitation: (origin: string, token: string) => invoke('invitation', origin, token),
  enroll: (input: unknown) => invoke<Account>('enroll', input),
  discoverLocalHubs: () => invoke<string[]>('local-discover'),
  openLocalHub: (address: string, destination?: string) =>
    invoke('local-open', address, destination),
  openMonitor: (options: unknown) => invoke('open-monitor', options),
  monitorContext: () => invoke<Monitor>('monitor-context'),
  moveMonitor: (id: number) => invoke('move-monitor', id),
  onMonitorClose(handler: () => void) {
    const listener = () => handler();
    ipcRenderer.on('home:monitor-close', listener);
    return () => ipcRenderer.off('home:monitor-close', listener);
  },
  settings: () => invoke('shell-settings'),
  saveReport: (homeId: string, rows: unknown[][]) => invoke('save-report', homeId, rows),
  savePlcBackup: (homeId: string, deviceId: string) => invoke('save-plc-backup', homeId, deviceId),
  saveSettings: (value: unknown) => invoke('shell-save', value),
  onShell(handler: (data: WireObject) => void) {
    const listener = (_event: Electron.IpcRendererEvent, data: WireObject) => handler(data);
    ipcRenderer.on('home:shell', listener);
    return () => ipcRenderer.off('home:shell', listener);
  },
  logout: () => invoke('logout'),
  homes: () => invoke<Home[]>('homes'),
  refreshAccount: () => invoke<Account>('refreshAccount'),
  setIllustration: (homeId: string, illustration: string) =>
    invoke<Home>('setIllustration', homeId, illustration),
  tileLayout: (homeId: string) => invoke<TileLayout>('tileLayout', homeId),
  saveTileLayout: (homeId: string, layout: TileLayout) =>
    invoke<TileLayout>('saveTileLayout', homeId, layout),
  tilePosition: (homeId: string) => invoke<number>('tilePosition', homeId),
  setTilePosition: (homeId: string, position: number) =>
    invoke('setTilePosition', homeId, position),
  snapshot: (homeId: string) => invoke<Dashboard>('snapshot', homeId),
  portal: <T = WireObject,>(
    id: string,
    homeId: string | undefined,
    scope: string,
    route: string,
    method?: string,
    body?: unknown,
  ) => invoke<T>('portal', id, homeId, scope, route, method, body),
  cancelPortal: (id: string) => invoke('cancel-portal', id),
  onUploadProgress: (handler: (data: WireObject) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: WireObject) => handler(data);
    ipcRenderer.on('home:upload-progress', listener);
    return () => ipcRenderer.off('home:upload-progress', listener);
  },
  camera: (id: string, homeId: string, route: string, method?: string, body?: unknown) =>
    invoke('camera', id, homeId, route, method, body),
  cancelCamera: (id: string) => invoke('cancel-camera', id),
  saveRecording: (homeId: string, route: string) => invoke('save-recording', homeId, route),
  command: (homeId: string, action: unknown) => invoke('command', homeId, action),
  users: () => invoke<People>('users'),
  events: (homeId: string) => invoke<WireObject[]>('events', homeId),
  history: <T extends number | string>(homeId: string, deviceId: string, hours: T) =>
    invoke<T extends number ? ThermostatPoint[] : History>('history', homeId, deviceId, hours),
};
contextBridge.exposeInMainWorld('homeCloud', homeCloud);
export type HomeBridge = typeof homeCloud;
