/**
 * @file monitor-settings.ts
 * @brief Only the selected screen is browser-local. The hub owns all camera assignments.
 */
import {
  MAX_MONITOR_SCREENS,
  monitorLayout,
  monitorLayouts,
  type CameraView,
  type MonitorSettings,
  type MonitorView,
} from '../../../../shared/cameras.js';
import { api, jsonBody } from '../../api';
import { homeId } from '../../portal';

const endpoint = '/cameras/monitor';
const legacyKey = homeId ? `fcplcn.camera-monitor.${homeId}` : 'fcplcn.camera-monitor';
export const screens = Array.from({ length: MAX_MONITOR_SCREENS }, (_, i) => i + 1);
export const slots = Array.from({ length: monitorLayouts['9'].slots }, (_, i) => i);

/** @brief Разделяет сохранённые номера экранов монитора по домам. */
function selectedKey(owner: string) {
  return `${legacyKey}.screen.${owner}`;
}

/** @brief Запоминает выбранный экран только в текущем браузере. */
export function selectScreen(owner: string, screen: number) {
  try {
    localStorage.setItem(selectedKey(owner), String(screen));
    // Two windows on the same PC can drive different physical displays.
    sessionStorage.setItem(selectedKey(owner), String(screen));
  } catch {
    // The hub still persists all layouts if browser storage is disabled.
  }
}

/** @brief Читает локальные настройки монитора с учётом прежнего формата. */
function stored(key: string, tab = false) {
  try {
    return (tab ? sessionStorage : localStorage).getItem(key);
  } catch {
    return null;
  }
}

/** @brief Проверяет сохранённую в браузере раскладку перед переносом на хаб. */
function legacySettings(raw: string, cameraIds: Set<string>): MonitorSettings | null {
  try {
    const saved = JSON.parse(raw) as Partial<MonitorSettings> | null;
    if (!saved || !monitorLayout(saved.layout) || !Array.isArray(saved.cameras)) return null;
    const assigned = new Set<string>();
    const cameras = saved.cameras.slice(0, slots.length).map((id) => {
      if (!cameraIds.has(id) || assigned.has(id)) return '';
      assigned.add(id);
      return id;
    });
    // The same address can now belong to a different hub.
    if (saved.cameras.some(Boolean) && !assigned.size) return null;
    return { layout: saved.layout, cameras };
  } catch {
    return null;
  }
}

/** @brief Отправляет назначения камер одного экрана с текущей ревизией. */
export function writeScreen(view: MonitorView, screen: number, settings: MonitorSettings) {
  return api<MonitorView>(endpoint, {
    method: 'PUT',
    ...jsonBody({
      screen,
      baseRevision: view.screens.find((entry) => entry.screen === screen)?.revision ?? 0,
      name: settings.name,
      layout: settings.layout,
      cameras: settings.cameras,
    }),
  });
}

let migration: Promise<void> | undefined;

/** @brief Before the next hub backup, import this browser's old grid even if the monitor isn't opened. */
export function migrateMonitor(signal: AbortSignal) {
  if (!stored(legacyKey)) return;
  migration = api<{ cameras: CameraView[] }>('/cameras', { signal })
    .then(({ cameras }) => readMonitor(new Set(cameras.map((camera) => camera.id)), signal))
    .then(
      () => {},
      () => {
        // Keep local storage intact if offline. Opening the monitor will retry and report errors.
      },
    );
}

/** @brief Загружает экраны и восстанавливает допустимый номер выбранного экрана. */
export async function loadMonitor(cameraIds: Set<string>, signal: AbortSignal) {
  await migration;
  return readMonitor(cameraIds, signal);
}

/** @brief Other browsers can have different legacy grids. Import into a free screen, never over a saved one. */
async function readMonitor(cameraIds: Set<string>, signal: AbortSignal) {
  let view = await api<MonitorView>(endpoint, { signal });
  const key = selectedKey(view.owner);
  const selected = Number(stored(key, true) ?? stored(key));
  const fallback = screens.includes(selected) ? selected : 1;
  const raw = stored(legacyKey);
  const legacy = raw && legacySettings(raw, cameraIds);
  if (!legacy) return { view, screen: fallback };
  const existing = view.screens.find(
    (entry) =>
      entry.layout === legacy.layout &&
      slots.every((i) => (entry.cameras[i] ?? '') === (legacy.cameras[i] ?? '')),
  );
  const screen =
    existing?.screen ??
    screens.find((number) => !view.screens.some((entry) => entry.screen === number));
  if (!screen) return { view, screen: fallback };
  if (!existing) view = await writeScreen(view, screen, legacy);
  selectScreen(view.owner, screen);
  try {
    if (stored(legacyKey) === raw) localStorage.removeItem(legacyKey);
  } catch {
    // An identical layout is recognized next time.
  }
  return { view, screen };
}
