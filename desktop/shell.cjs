'use strict';
const fs = require('node:fs');
const { join, isAbsolute } = require('node:path');
const { ClientError } = require('./cloud.cjs');

const defaults = {
  background: false,
  startup: false,
  notifications: true,
  sound: 'system',
  camera: false,
};
function preferences(value) {
  if (
    !value ||
    Object.keys(defaults).some((key) => typeof value[key] !== typeof defaults[key]) ||
    !['silent', 'system', 'chime', 'pulse', 'signal'].includes(value.sound)
  )
    throw new ClientError('Проверьте параметры приложения.');
  return Object.fromEntries(Object.keys(defaults).map((key) => [key, value[key]]));
}

function desktopEntry(executable, title) {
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
function startup(app, enabled, title) {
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

function createShell({ electron, title, root, owner, monitors, cloud, preview }) {
  const { app, Tray, Menu, Notification, nativeImage } = electron;
  const file = join(app.getPath('userData'), 'desktop-settings.json');
  let settings = { ...defaults };
  try {
    settings = preferences(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {}
  let tray,
    quitting = false,
    stop,
    unread = 0;
  let active;
  const live = new Map();
  const valid = () => active && active === cloud.session && !active.abort.signal.aborted;
  function send(data) {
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
  function badge(n) {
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
  function notify(event) {
    if (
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
        const first = live.keys().next().value;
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
      (event) => {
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
  function save(input) {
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
module.exports = { createShell, desktopEntry, preferences };
