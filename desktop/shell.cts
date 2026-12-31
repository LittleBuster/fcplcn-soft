/**
 * @file shell.cts
 * @brief Desktop preferences, tray controls and notifications.
 */
'use strict';
import type { CloudSession, WireObject } from './model.js';
const fs: typeof import('node:fs') = require('node:fs');
const { join, isAbsolute }: typeof import('node:path') = require('node:path');
const { ClientError } = require('./cloud.cts');

const defaults = {
  background: false,
  startup: false,
  notifications: true,
  sound: 'system',
  camera: false,
};
/** @brief Validate and apply desktop preferences. */
function preferences(value: WireObject) {
  if (
    !value ||
    (Object.keys(defaults) as (keyof typeof defaults)[]).some(
      (key) => typeof value[key] !== typeof defaults[key],
    ) ||
    !['silent', 'system', 'chime', 'pulse', 'signal'].includes(value.sound)
  )
    throw new ClientError('Проверьте параметры приложения.');
  return Object.fromEntries(
    (Object.keys(defaults) as (keyof typeof defaults)[]).map((key) => [key, value[key]]),
  ) as typeof defaults;
}

/** @brief Escape the executable path for a Linux desktop entry. */
function desktopEntry(executable: string, title: string) {
  if (!isAbsolute(executable) || /[\r\n\0]/.test(executable))
    throw new Error('Invalid application path');
  const escaped = executable
    .replaceAll('%', '%%')
    .replace(/["`$\\]/g, '\\$&')
    .replaceAll('\\', '\\\\');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=' + title,
    'Exec="' + escaped + '"',
    'Terminal=false',
    '',
  ].join('\n');
}
/** @brief Apply automatic launch settings on the current platform. */
function startup(app: Electron.App, enabled: boolean, title: string) {
  // Always point to the portable executable itself, never a transient extraction directory.
  const path =
    process.platform === 'win32'
      ? process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
      : process.platform === 'linux'
        ? process.env.APPIMAGE || process.execPath
        : process.execPath;
  if (process.platform !== 'linux') {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      ...(process.platform === 'win32' ? { path, name: title } : {}),
    });
    return;
  }
  const base = process.env.XDG_CONFIG_HOME || join(app.getPath('home'), '.config');
  const folder = join(base, 'autostart'),
    file = join(folder, 'fcplcn-home.desktop');
  if (!enabled) return fs.rmSync(file, { force: true });
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(file, desktopEntry(path, title), { mode: 0o600 });
}

/** @brief Integrate Home with the tray and desktop notification service. */
function createShell({
  electron,
  title,
  root,
  owner,
  monitors,
  cloud,
  preview,
}: {
  electron: typeof import('electron');
  title: string;
  root: string;
  owner: () => Electron.BrowserWindow | undefined;
  monitors: import('./windows.cts').Monitors;
  cloud: import('./cloud.cts').Cloud;
  preview: boolean;
}) {
  const { app, Tray, Menu, Notification, nativeImage } = electron;
  const file = join(app.getPath('userData'), 'desktop-settings.json');
  let settings = { ...defaults };
  try {
    settings = preferences(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {}
  let tray: Electron.Tray | undefined,
    quitting = false,
    stop: (() => void) | undefined,
    unread = 0;
  let active: CloudSession | undefined;
  const live = new Map<Electron.Notification, string>();
  const valid = () => active && active === cloud.session && !active.abort.signal.aborted;
  function send(data: WireObject) {
    const view = owner();
    if (view && !view.isDestroyed()) view.webContents.send('home:shell', data);
  }
  function show() {
    const view = owner();
    if (!view || view.isDestroyed()) return;
    if (view.isMinimized()) view.restore();
    view.show();
    view.focus();
  }
  function badge(n: number) {
    if (!Number.isSafeInteger(n) || n < 0) return;
    unread = n;
    if (process.platform === 'darwin') app.dock?.setBadge(n ? String(n) : '');
    if (tray) tray.setToolTip(n ? title + ' · Непрочитанных ' + n : title);
    send({ type: 'unread', count: n });
  }
  if (!preview) {
    try {
      const size = process.platform === 'darwin' ? 18 : 24;
      tray = new Tray(
        nativeImage
          .createFromPath(join(root, 'assets', 'icon.png'))
          .resize({ width: size, height: size }),
      );
      tray.setToolTip(title);
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: 'Открыть ' + title, click: show },
          {
            label: 'Настройки приложения',
            click() {
              show();
              send({ type: 'settings' });
            },
          },
          { type: 'separator' },
          { label: 'Завершить работу', click: () => app.quit() },
        ]),
      );
      if (process.platform !== 'darwin') tray.on('click', show);
    } catch {
      tray?.destroy();
      tray = undefined;
    }
  }
  app.on('activate', show);
  app.on('before-quit', () => {
    quitting = true;
  });
  function stopAlerts() {
    stop?.();
    stop = undefined;
    active = undefined;
    for (const note of live.keys()) note.close();
    live.clear();
    if (unread) badge(0);
  }
  app.once('will-quit', () => {
    stopAlerts();
    tray?.destroy();
  });
  function notify(event: WireObject) {
    if (
      !active ||
      !valid() ||
      !active.user.notificationsEnabled ||
      !active.homes.some((h) => h.id === event.homeId)
    )
      return;
    send({ type: 'event', sound: settings.notifications ? settings.sound : 'silent' });
    if (!settings.notifications) return;
    const episode = active;
    const { homeId, cameraId } = event;
    const viewCamera = event.kind === 'security' && cameraId && !event.recovered;
    const open = async () => {
      try {
        await monitors.open({ homeId, cameraId });
      } catch {
        if (episode === active && valid()) send({ type: 'inbox' });
      }
    };
    if (settings.camera && viewCamera) void open();
    if (!Notification.isSupported()) return;
    try {
      const photo =
        event.photo?.startsWith('data:image/jpeg;base64,') && event.photo.length < 3000000
          ? nativeImage.createFromDataURL(event.photo)
          : undefined;
      const note = new Notification({
        title: title + ' · ' + event.homeName,
        body: event.message.slice(0, 512),
        silent: settings.sound !== 'system',
        icon: photo && !photo.isEmpty() ? photo : join(root, 'assets', 'icon.png'),
      });
      note.once('click', () => {
        if (
          episode !== active ||
          !active ||
          !valid() ||
          !active.user.notificationsEnabled ||
          !active.homes.some((h) => h.id === homeId)
        )
          return;
        show();
        if (viewCamera && !settings.camera) void open();
        else send({ type: 'inbox' });
      });
      const forget = () => live.delete(note);
      note.once('close', forget);
      note.once('failed', forget);
      if (live.size >= 12) {
        const first = live.keys().next().value!;
        live.delete(first);
        first.close();
      }
      live.set(note, homeId);
      note.show();
    } catch {
      /* Notification permissions do not affect the cloud inbox. */
    }
  }
  function sync() {
    monitors.prune();
    for (const [note, id] of live)
      if (!cloud.session?.homes.some((h) => h.id === id)) {
        live.delete(note);
        note.close();
      }
    if (active && (active !== cloud.session || !active.user.notificationsEnabled)) stopAlerts();
    if (
      active ||
      cloud.session?.passwordPrompt ||
      !cloud.session?.user?.notificationsEnabled ||
      preview
    )
      return;
    active = cloud.session;
    const target = active;
    stop = cloud.subscribeNotifications(
      (event: WireObject) => {
        if (active === target) notify(event);
      },
      () => {
        if (cloud.session === target || !cloud.session) send({ type: 'expired' });
      },
      (count) => {
        if (active === target && valid()) badge(count);
      },
    );
    target.abort.signal.addEventListener(
      'abort',
      () => {
        if (active === target) stopAlerts();
      },
      { once: true },
    );
  }
  function get() {
    return { ...settings, tray: !!tray, packaged: app.isPackaged };
  }
  function save(input: WireObject) {
    const next = preferences(input);
    if (next.background && !tray) throw new ClientError('Значок приложения недоступен.');
    const changed = next.startup !== settings.startup;
    if (changed && !app.isPackaged)
      throw new ClientError('Автозапуск доступен в собранном приложении.');
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
      if (changed) startup(app, next.startup, title);
      fs.renameSync(file + '.tmp', file);
      settings = next;
      return get();
    } catch {
      if (changed)
        try {
          startup(app, settings.startup, title);
        } catch {}
      throw new ClientError(
        'Не удалось сохранить настройки. Проверьте права на автозапуск и запись файлов.',
      );
    }
  }
  return {
    sync,
    stopAlerts,
    get,
    save,
    badge,
    shouldHide: () => !!tray && settings.background && !quitting,
  };
}
export type Shell = ReturnType<typeof createShell>;
module.exports = { createShell, desktopEntry, preferences };
