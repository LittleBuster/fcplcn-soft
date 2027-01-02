/**
 * @file cameras.browser.cts
 * @brief Exercise the same camera page in the hub and in the cloud iframe.
 */
'use strict';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { readFile }: typeof import('node:fs/promises') = require('node:fs/promises');

/** @brief Verify camera editing, recording controls and snapshot previews. */
async function checkCameraPage({
  page,
  scope,
  expect,
  prefix,
  screenshot,
}: {
  page: import('playwright-core').Page;
  scope: import('playwright-core').Page | import('playwright-core').FrameLocator;
  expect: typeof import('@playwright/test').expect;
  prefix: string;
  screenshot?: (name?: string) => Promise<unknown>;
}) {
  const credentials = 'camera-browser-test-password';
  const folder = scope.locator('[data-camera-recording-folder]');
  const picker = scope.locator('dialog[data-camera-folder-dialog]');
  const openFolder = () => scope.locator('[data-camera-folder-open]').click();
  async function chooseFolder(expected: Fixture) {
    const [reply] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(prefix + '/archive-folders') &&
          response.request().method() === 'POST',
      ),
      picker.locator('[data-camera-folder-confirm]').click(),
    ]);
    assert.ok(reply.ok(), await reply.text());
    // Choosing a directory must never submit the other fields, including new passwords.
    assert.deepEqual(reply.request().postDataJSON(), expected);
    assert.equal((await reply.json()).folder, expected.folder);
    await expect(picker).toBeHidden();
    await expect(folder).toHaveValue(expected.folder);
  }
  async function createFolder(name: string, path: string) {
    await picker.locator('[data-camera-folder-new]').click();
    await expect(picker.locator('[data-camera-folder-name]')).toBeFocused();
    await picker.locator('[data-camera-folder-name]').fill(name);
    await chooseFolder({ folder: path });
  }
  const snapshots: import('playwright-core').Request[] = [];
  const record = (request: import('playwright-core').Request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith(prefix) && pathname.endsWith('/snapshot')) snapshots.push(request);
  };
  page.on('request', record);
  try {
    await expect(scope.getByRole('heading', { name: 'Камеры', exact: true })).toBeVisible();
    await scope.locator('[data-camera-discover]').click();
    await scope.locator('[data-camera-discover-field="address"]').fill('192.168.10.1');
    await scope.locator('[data-camera-discover-run]').click();
    const found = scope.locator('[data-camera-discovered="192.168.10.70"]');
    await expect(found).toContainText('Камера у ворот');
    await found.getByRole('button', { name: /^Добавить камеру/ }).click();
    const field = (name: string) => scope.locator(`[data-camera-field="${name}"]`);
    await expect(field('name')).toHaveValue('Камера у ворот');
    await expect(field('host')).toHaveValue('192.168.10.70');
    await expect(field('password')).toHaveValue('');
    await expect(scope.getByRole('combobox', { name: 'Качество фото' })).toHaveCount(0);
    await expect(scope.getByRole('combobox', { name: 'Профиль потока' })).toHaveCount(0);
    await field('username').fill('camera-browser-user');
    await field('password').fill(credentials);
    await scope.locator('[data-camera-profiles]').click();
    await expect(field('channel').locator('option[value="main"]')).toHaveCount(1);
    await field('channel').selectOption('main');
    await scope.locator('[data-camera-recording-enabled]').check();
    await scope.locator('[data-camera-recording-channel]').selectOption('sub');
    await scope.locator('[data-camera-recording-retention]').fill('8');
    await expect(folder).not.toBeEditable();
    await openFolder();
    await createFolder('Въезд', 'Въезд');
    await openFolder();
    await picker.locator('[data-camera-folder-entry="Въезд"]').click();
    await createFolder('Ворота', 'Въезд/Ворота');
    await expect(field('password')).toHaveValue(credentials);
    const [created] = await Promise.all([
      page.waitForResponse(
        (reply) => reply.url().endsWith(prefix) && reply.request().method() === 'POST',
      ),
      scope.locator('[data-camera-save]').click(),
    ]);
    assert.equal(created.status(), 201, await created.text());
    const camera = await created.json();
    assert.equal(camera.settings.hasPassword, true);
    assert.equal(camera.settings.channel, 'main');
    assert.deepEqual(camera.settings.profiles, [
      { id: 'main', name: 'Основной поток' },
      { id: 'sub', name: 'Дополнительный поток' },
    ]);
    assert.deepEqual(camera.settings.recording, {
      enabled: true,
      channel: 'sub',
      retentionDays: 8,
      folder: 'Въезд/Ворота',
    });
    assert.equal(JSON.stringify(camera).includes(credentials), false);
    const tile = scope.locator(`[data-camera-card="${camera.id}"]`);
    const preview = tile.locator('[data-camera-thumbnail]');
    const indicator = preview.locator('[data-camera-rec]');
    const recordingEnabled = tile.locator('[data-camera-recording-enabled]');
    await expect(tile).toContainText('Камера у ворот');
    const photo = preview.locator('img');
    await expect(photo).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
    await expect
      .poll(() => photo.evaluate((image) => (image as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
    assert.equal(snapshots.length, 1);
    const previewTime = await tile.locator('time').getAttribute('datetime');
    assert.ok(previewTime);
    await preview.click();
    const viewer = scope.getByRole('dialog', { name: 'Камера у ворот' });
    await expect(viewer).toBeVisible();
    const resolution = await photo.evaluate(
      ({ naturalWidth, naturalHeight }: HTMLImageElement) => `${naturalWidth} × ${naturalHeight}`,
    );
    await expect(viewer.getByText(`Разрешение ${resolution}`, { exact: true })).toBeVisible();
    const chooser = viewer.getByRole('combobox', { name: 'Профиль потока' });
    await expect(chooser).toHaveValue('main');
    await expect(chooser.locator('option[value="sub"]')).toHaveText('Дополнительный поток');
    await expect(viewer.getByRole('combobox', { name: 'Качество фото' })).toHaveCount(0);
    await screenshot?.();
    const [switched] = await Promise.all([
      page.waitForResponse((reply) =>
        reply.url().endsWith(`${prefix}/${camera.id}/snapshot?channel=sub`),
      ),
      chooser.selectOption('sub'),
    ]);
    assert.equal(switched.status(), 200, await switched.text());
    await expect(chooser).toBeEnabled();
    await expect(chooser).toHaveValue('sub');
    const [refresh] = await Promise.all([
      page.waitForResponse((reply) =>
        reply.url().endsWith(`${prefix}/${camera.id}/snapshot?channel=sub`),
      ),
      viewer.locator('[data-camera-full-photo]').click(),
    ]);
    assert.equal(refresh.status(), 200, await refresh.text());
    assert.equal(refresh.headers()['cache-control'], 'no-store');
    await expect(viewer.locator('[data-camera-full-photo]')).toHaveAttribute('aria-busy', 'false');
    await expect(viewer.getByText(`Разрешение ${resolution}`, { exact: true })).toBeVisible();
    assert.equal(snapshots.length, 3);
    await viewer.getByRole('button', { name: 'Закрыть' }).click();
    await expect(viewer).toBeHidden();
    await preview.click();
    await expect(chooser).toHaveValue('main');
    await expect(viewer.locator('time')).toHaveAttribute('datetime', previewTime);
    assert.equal(snapshots.length, 3);
    await viewer.getByRole('button', { name: 'Закрыть' }).click();
    await expect(viewer).toBeHidden();
    await scope.locator('[data-camera-refresh-all]').click();
    await expect.poll(() => snapshots.length).toBe(4);
    await expect(preview).toHaveAttribute('aria-busy', 'false');
    assert.equal(new URL(snapshots.at(-1)!.url()).search, '');

    await tile.locator('[data-camera-settings] summary').click();
    await expect(field('password')).toHaveValue('');
    await expect(tile.locator('[data-camera-recording-channel]')).toHaveValue('sub');
    await expect(folder).toHaveValue('Въезд/Ворота');
    await expect(scope.getByRole('combobox', { name: 'Качество фото' })).toHaveCount(0);
    await expect(scope.getByRole('combobox', { name: 'Профиль потока' })).toHaveCount(0);
    await expect(field('channel').locator('option[value="sub"]')).toHaveText(
      'Дополнительный поток',
    );
    await expect(tile.locator('[data-camera-recording-channel] option[value="main"]')).toHaveText(
      'Основной поток',
    );
    await field('channel').selectOption('sub');
    const retention = tile.locator('[data-camera-recording-retention]');
    await retention.fill('11');
    await openFolder();
    await expect(picker.locator('[data-camera-folder-entry="Въезд/Ворота"]')).toBeVisible();
    await expect(picker.locator('.recording-folder-destination')).toHaveText(
      'Записывать в Въезд/Ворота',
    );
    await screenshot?.('folder');
    await picker.locator('[data-camera-folder-root]').click();
    await picker.locator('[data-camera-folder-entry="Въезд"]').click();
    await picker.locator('[data-camera-folder-cancel]').click();
    await expect(picker).toBeHidden();
    await expect(folder).toHaveValue('Въезд/Ворота');
    await openFolder();
    await picker.locator('[data-camera-folder-root]').click();
    await picker.locator('[data-camera-folder-entry="Въезд"]').click();
    await chooseFolder({ folder: 'Въезд', id: camera.id, baseRevision: camera.revision });
    await expect(retention).toHaveValue('11');
    await expect(field('channel')).toHaveValue('sub');

    // Re-read from the hub before saving the rest of the form.
    const list = await page.request.get(new URL(prefix, page.url()).href);
    assert.equal(list.status(), 200, await list.text());
    const saved = (await list.json()).cameras.find(({ id }: Fixture) => id === camera.id);
    assert.equal(saved.revision, camera.revision + 1);
    assert.equal(saved.settings.channel, 'main');
    assert.deepEqual(saved.settings.recording, {
      ...camera.settings.recording,
      folder: 'Въезд',
    });
    assert.equal(snapshots.length, 4);
    if (process.env.FCPLCN_TEST_HLS_PLAYBACK === '1')
      await expect(indicator.filter({ hasText: /^REC$/ })).toBeVisible({ timeout: 15000 });
    // Keep an old status poll in flight across the save. Afterward a replacement
    // hub can confirm recording for the same ID at a lower revision.
    const listUrl = new URL(prefix, page.url()).href;
    const old = Promise.withResolvers<import('playwright-core').Route>();
    const restored = Promise.withResolvers<import('playwright-core').Route>();
    let first = true;
    const holdPoll = (route: import('playwright-core').Route) => {
      (first ? old : restored).resolve(route);
      first = false;
    };
    const recording = (revision: number) => ({
      json: { cameras: [{ ...saved, revision, recordingStatus: { state: 'recording' } }] },
    });
    await page.route(listUrl, holdPoll);
    await page.waitForRequest(listUrl);
    await recordingEnabled.uncheck();
    const [updated] = await Promise.all([
      page.waitForResponse(
        (reply) =>
          reply.url().endsWith(`${prefix}/${camera.id}`) && reply.request().method() === 'PUT',
      ),
      scope.locator('[data-camera-save]').click(),
    ]);
    assert.equal(updated.status(), 200, await updated.text());
    const updatedSettings = (await updated.json()).settings;
    assert.equal(updatedSettings.channel, 'sub');
    assert.equal(updatedSettings.recording.enabled, false);
    assert.equal(updatedSettings.recording.folder, 'Въезд');
    assert.equal(updatedSettings.recording.retentionDays, 11);
    await expect(indicator).toHaveCount(0);
    await expect.poll(() => snapshots.length).toBe(5);
    await expect(photo).toBeVisible();
    await (await old.promise).fulfill(recording(saved.revision));
    await page.waitForRequest(listUrl);
    await expect(indicator).toHaveCount(0);
    await (await restored.promise).fulfill(recording(camera.revision));
    await page.unroute(listUrl, holdPoll);
    await expect(indicator).toBeVisible();
    await expect(recordingEnabled).not.toBeChecked();
    await expect(indicator).toHaveCount(0, { timeout: 10000 });

    await field('protocol').selectOption('rtsp');
    await field('rtspAuthentication').selectOption('query');
    await expect(field('rtspPath')).toHaveValue('/stream{channel0}');
    await field('channel').selectOption('2');
    await field('password').fill(credentials);
    await recordingEnabled.check();
    const [rtsp] = await Promise.all([
      page.waitForResponse(
        (reply) =>
          reply.url().endsWith(`${prefix}/${camera.id}`) && reply.request().method() === 'PUT',
      ),
      scope.locator('[data-camera-save]').click(),
    ]);
    assert.equal(rtsp.status(), 200, await rtsp.text());
    const settings = (await rtsp.json()).settings;
    assert.equal(settings.rtspAuthentication, 'query');
    assert.equal(settings.rtspPath, '/stream{channel0}');
    assert.equal(settings.channel, '2');
    assert.equal(settings.profiles, undefined);
    assert.equal(settings.recording.enabled, true);
    await expect.poll(() => snapshots.length).toBe(6);
    await expect(photo).toBeVisible();
    return camera.id;
  } finally {
    page.off('request', record);
  }
}

/** @brief Simulate a media codec failure on the active player. */
async function unsupportedVideo(player: import('playwright-core').Locator) {
  await player.locator('video').evaluate((video: Fixture) => {
    Object.defineProperty(video, 'error', {
      configurable: true,
      value: { code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED },
    });
    try {
      video.dispatchEvent(new Event('error'));
    } finally {
      delete video.error;
    }
  });
}

/** @brief Exercise live playback, archive selection and clip download. */
async function checkCameraPlayback({
  page,
  scope,
  expect,
  id,
  prefix,
}: {
  page: import('playwright-core').Page;
  scope: import('playwright-core').Page | import('playwright-core').FrameLocator;
  expect: typeof import('@playwright/test').expect;
  id: string;
  prefix: string;
}) {
  const tile = scope.locator(`[data-camera-card="${id}"]`);
  await expect(
    tile.locator('[data-camera-thumbnail] [data-camera-rec]', { hasText: /^REC$/ }),
  ).toBeVisible({ timeout: 15000 });
  const start = () =>
    page.waitForResponse(
      (reply) =>
        reply.url().endsWith(`${prefix}/${id}/stream`) && reply.request().method() === 'POST',
    );
  const stop = (streamId: string) =>
    page.waitForResponse(
      (reply) =>
        reply.url().endsWith(`/camera-streams/${streamId}`) &&
        reply.request().method() === 'DELETE',
    );
  const open = tile.locator('[data-camera-video]');
  const [started] = await Promise.all([start(), open.click()]);
  assert.equal(started.status(), 202, await started.text());
  assert.equal(started.request().postDataJSON().channel, undefined);
  assert.equal(started.request().postDataJSON().quality, undefined);
  const player = scope.locator('.camera-video-player');
  const viewer = scope.getByRole('dialog', { name: 'Камера у ворот' });
  const chooser = viewer.getByRole('combobox', { name: 'Профиль потока' });
  await expect(chooser).toHaveValue('2');
  await expect(chooser.locator('option[value="2"]')).toContainText('по умолчанию');
  await expect(viewer.getByRole('combobox', { name: 'Качество видео' })).toHaveCount(0);
  await expect(player).toHaveAttribute('data-camera-video-state', 'ready', { timeout: 20000 });
  await expect(scope.locator('.camera-video-resolution')).toHaveText('Разрешение 640 × 360');
  await expect
    .poll(
      () => player.locator('video').evaluate((video) => (video as HTMLVideoElement).currentTime),
      { timeout: 15000 },
    )
    .toBeGreaterThan(0);
  const { id: streamId } = await started.json();
  const [replaced, restarted] = await Promise.all([
    stop(streamId),
    start(),
    chooser.selectOption('1'),
  ]);
  assert.equal(replaced.status(), 200, await replaced.text());
  assert.equal(restarted.status(), 202, await restarted.text());
  assert.equal(restarted.request().postDataJSON().channel, '1');
  await expect(chooser).toHaveValue('1');
  const { id: newStreamId } = await restarted.json();
  assert.notEqual(newStreamId, streamId);
  await expect(player).toHaveAttribute('data-camera-video-state', 'ready', { timeout: 20000 });
  const [stopped] = await Promise.all([
    stop(newStreamId),
    viewer.getByRole('button', { name: 'Закрыть' }).click(),
  ]);
  assert.equal(stopped.status(), 200, await stopped.text());
  await expect(player).toHaveCount(0);

  const [reopened] = await Promise.all([start(), open.click()]);
  assert.equal(reopened.status(), 202, await reopened.text());
  assert.equal(reopened.request().postDataJSON().channel, undefined);
  await expect(chooser).toHaveValue('2');
  const { id: defaultStreamId } = await reopened.json();
  const [defaultStopped] = await Promise.all([
    stop(defaultStreamId),
    viewer.getByRole('button', { name: 'Закрыть' }).click(),
  ]);
  assert.equal(defaultStopped.status(), 200, await defaultStopped.text());

  await tile.locator('[data-camera-archive]').click();
  const archive = scope.getByRole('dialog', { name: 'Архив · Камера у ворот' });
  await expect(archive.getByRole('combobox', { name: 'Профиль потока' })).toHaveCount(0);
  const date = archive.locator('[data-camera-archive-date]');
  const today = await date.inputValue();
  await date.fill('2000-01-01');
  await expect(archive.getByText('За эту дату записей нет.')).toBeVisible();
  await date.fill(today);
  const fragments = archive.locator('[data-camera-archive-fragment]');
  const playing = archive.locator('[data-camera-archive-playing]');
  const playingLabel = archive.locator('[data-camera-archive-playing-label]');
  const refresh = archive.getByRole('button', { name: 'Обновить архив' });
  await expect
    .poll(
      async () => {
        const count = await fragments.count();
        if (count < 2 && (await refresh.isEnabled())) await refresh.click();
        return count;
      },
      { timeout: 15000, intervals: [1000] },
    )
    .toBeGreaterThanOrEqual(2);
  await expect(playing).toHaveCount(0);
  await expect(playingLabel).toHaveCount(0);
  const play = archive.locator('[data-camera-archive-play]');
  await expect(play).toBeEnabled({ timeout: 20000 });
  const at = await archive.locator('[data-camera-archive-time]').evaluate((input) => {
    const day = (input as HTMLInputElement).form!.querySelector<HTMLInputElement>(
      '[data-camera-archive-date]',
    )!.value;
    return new Date(`${day}T${(input as HTMLInputElement).value}`).getTime();
  });
  const [recorded] = await Promise.all([start(), play.click()]);
  assert.equal(recorded.status(), 202, await recorded.text());
  assert.equal(recorded.request().postDataJSON().archiveAt, at);
  const { id: archiveStreamId, archiveStartAt } = await recorded.json();
  assert.ok(Number.isSafeInteger(archiveStartAt) && archiveStartAt <= at);
  await expect(player).toHaveAttribute('data-camera-video-state', 'ready', { timeout: 20000 });
  await expect(playing).toBeVisible();
  await expect(playingLabel).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 20000 }),
    archive.locator('[data-camera-download]').click(),
  ]);
  const downloadUrl = new URL(download.url());
  assert.equal(downloadUrl.pathname, `${prefix}/${id}/archive-download`);
  const downloadAt = Number(downloadUrl.searchParams.get('at'));
  assert.ok(Number.isSafeInteger(downloadAt) && downloadAt >= at);
  assert.match(download.suggestedFilename(), /^FCPLCn-[a-zA-Z0-9._-]+\.ts$/);
  const downloaded = await readFile(await download.path());
  assert.equal(downloaded[0], 0x47);
  assert.equal(downloaded.length % 188, 0);
  await expect(archive).toBeVisible();
  await expect(player).toHaveAttribute('data-camera-video-state', 'ready');
  const [archiveStopped] = await Promise.all([stop(archiveStreamId), unsupportedVideo(player)]);
  assert.equal(archiveStopped.status(), 200, await archiveStopped.text());
  await expect(player.getByRole('alert')).toContainText('не поддерживает кодек записи');
  await expect(archive.locator('[data-camera-download]')).toBeVisible();
  const url = '**' + prefix + '/' + id + '/stream';
  await page.route(url, (route) => route.fulfill({ status: 503, json: { error: 'Ошибка HLS' } }), {
    times: 1,
  });
  await player.getByRole('button', { name: 'Повторить' }).click();
  await expect(player.getByRole('alert')).toContainText('Ошибка HLS');
  await expect(archive.locator('[data-camera-download]')).toHaveAttribute(
    'href',
    new RegExp('at=' + at + '$'),
  );
  await archive.getByRole('button', { name: 'Закрыть' }).click();
}

/** @brief Register a second test source for simultaneous playback. */
async function addMonitorCamera(
  create: (input: Fixture) => Promise<import('playwright-core').APIResponse>,
) {
  const response = await create({
    name: 'Камера во дворе',
    host: '192.168.10.71',
    protocol: 'rtsp',
    onvifPort: 80,
    rtspPort: 554,
    rtspPath: '/stream{channel0}',
    channel: '1',
    username: '',
  });
  assert.equal(response.status(), 201, await response.text());
  return (await response.json()).id;
}

/** @brief Verify monitor layouts, recovery and stream cleanup. */
async function checkCameraMonitor({
  page,
  scope = page,
  expect,
  id,
  secondId,
  prefix,
  screenshot,
  reloadCameras = () => page.reload(),
  whilePlaying,
}: {
  page: import('playwright-core').Page;
  scope?: import('playwright-core').Page | import('playwright-core').FrameLocator;
  expect: typeof import('@playwright/test').expect;
  id: string;
  secondId: string;
  prefix: string;
  screenshot?: (name?: string) => Promise<unknown>;
  reloadCameras?: () => Promise<unknown>;
  whilePlaying?: (info: { streamId: string; playback: Fixture }) => Promise<unknown>;
}) {
  if (!secondId) {
    const endpoint = new URL(prefix, page.url());
    secondId = await addMonitorCamera((data?: unknown) =>
      page.request.post(endpoint.href, {
        headers: { Origin: endpoint.origin },
        data,
      }),
    );
    await reloadCameras();
  }

  const playback = process.env.FCPLCN_TEST_HLS_PLAYBACK === '1';
  // Keep the real start/stop requests while allowing the UI checks without FFmpeg playback.
  const streamPrefix = prefix.replace(/\/cameras$/, '/camera-streams');
  const statusRoute = new RegExp(`${streamPrefix}/[^/]+/status$`);
  const pending = (route: import('playwright-core').Route) =>
    route.fulfill({ json: { ready: false } });
  if (!playback) await page.route(statusRoute, pending);

  const monitor = scope.getByRole('dialog', { name: 'Монитор камер', exact: true });
  const open = scope.locator('[data-camera-monitor]');
  const close = monitor.getByRole('button', { name: 'Закрыть', exact: true });
  const layout = monitor.locator('[data-camera-monitor-layout]');
  const screen = monitor.locator('[data-camera-monitor-screen]');
  const tiles = monitor.locator('[data-camera-monitor-tile]');
  const tile = (index: number) => monitor.locator(`[data-camera-monitor-tile="${index}"]`);
  const selection = (index: number) => tile(index).locator('[data-camera-monitor-camera]');
  const start = (cameraId: string, timeout?: number) =>
    page.waitForResponse(
      (reply) =>
        reply.url().endsWith(`${prefix}/${cameraId}/stream`) && reply.request().method() === 'POST',
      { timeout },
    );
  const stop = (streamId: string, timeout?: number) =>
    page.waitForResponse(
      (reply) =>
        reply.url().endsWith(`${streamPrefix}/${streamId}`) &&
        reply.request().method() === 'DELETE',
      { timeout },
    );

  async function selectLayout(value: string, count: number) {
    await layout.selectOption(value);
    await expect(tiles).toHaveCount(count);
  }

  async function streamId(reply: import('playwright-core').Response) {
    assert.equal(reply.status(), 202, await reply.text());
    const body = reply.request().postDataJSON();
    for (const field of ['quality', 'channel', 'archiveAt']) assert.equal(body[field], undefined);
    const { id } = await reply.json();
    return id;
  }

  async function closeStreams(ids: string[]) {
    const [closed] = await Promise.all([
      Promise.all(ids.map((id: string) => stop(id))),
      close.click(),
    ]);
    for (const reply of closed) assert.equal(reply.status(), 200, await reply.text());
    await expect(monitor).toBeHidden();
  }

  async function waitForPlayback() {
    if (!playback) return;
    await expect
      .poll(
        () =>
          monitor
            .locator('video')
            .evaluateAll((videos) =>
              videos.map(
                (video) =>
                  video instanceof HTMLVideoElement && !video.paused && video.currentTime > 0,
              ),
            ),
        { timeout: 20000 },
      )
      .toEqual([true, true]);
  }

  async function checkFullscreen(firstStream: string) {
    const fullscreen = monitor.locator('[data-camera-monitor-fullscreen]');
    await expect(fullscreen).toBeVisible();
    if (!(await fullscreen.isEnabled())) return firstStream;

    const header = monitor.locator('.camera-monitor-header');
    const grid = monitor.locator('.camera-monitor-grid');
    const videos = monitor.locator('video');
    await expect(videos).toHaveCount(2);
    const originalVideos = await videos.elementHandles();
    const streamChanges: string[] = [];
    function recordStreamChange(request: import('playwright-core').Request) {
      const { pathname } = new URL(request.url());
      const method = request.method();
      if (
        (method === 'POST' && pathname.startsWith(`${prefix}/`) && pathname.endsWith('/stream')) ||
        (method === 'DELETE' && pathname.startsWith(`${streamPrefix}/`))
      )
        streamChanges.push(`${method} ${pathname}`);
    }

    async function checkSameVideos(objectFit: string) {
      await expect(videos).toHaveCount(originalVideos.length);
      for (const [index, original] of originalVideos.entries()) {
        const video = videos.nth(index);
        await expect(video).toHaveCSS('object-fit', objectFit);
        assert.ok(await video.evaluate((element, before) => element === before, original));
      }
    }

    page.on('request', recordStreamChange);
    try {
      await fullscreen.click();
      await expect
        .poll(() => monitor.evaluate((dialog) => dialog.contains(document.fullscreenElement)))
        .toBe(true);
      await expect(header).toBeHidden();
      await expect(monitor.getByRole('heading', { name: 'Монитор камер' })).toBeHidden();
      await expect(monitor.locator('.camera-monitor-actions')).toBeHidden();
      await expect(layout).toBeHidden();
      await expect(monitor.locator('[data-camera-monitor-camera]:visible')).toHaveCount(0);
      await expect(monitor.locator('.camera-monitor-empty > svg:visible')).toHaveCount(4);
      await expect(fullscreen).toBeHidden();
      await expect(close).toBeHidden();
      await expect
        .poll(() =>
          grid.evaluate((element) => {
            const { top, right, bottom, left } = element.getBoundingClientRect();
            return [top, right - window.innerWidth, bottom - window.innerHeight, left].every(
              (edge) => Math.abs(edge) <= 1,
            );
          }),
        )
        .toBe(true);
      await checkSameVideos('cover');
      await waitForPlayback();
      assert.deepEqual(streamChanges, []);

      if (playback) {
        // A paused decoder keeps its last frame and throws no media error.
        const [closed, restarted] = await Promise.all([
          stop(firstStream, 25_000),
          start(id, 25_000),
          videos.first().evaluate((video) => (video as HTMLVideoElement).pause()),
          expect(tile(0).getByRole('status')).toHaveText('Переподключаем камеру…', {
            timeout: 22_000,
          }),
        ]);
        assert.equal(closed.status(), 200);
        const recoveredStream = await streamId(restarted);
        assert.notEqual(recoveredStream, firstStream);
        await waitForPlayback();
        assert.deepEqual(streamChanges.splice(0), [
          `DELETE ${streamPrefix}/${firstStream}`,
          `POST ${prefix}/${id}/stream`,
        ]);
        firstStream = recoveredStream;
      }

      await page.keyboard.press('Escape');
      await expect
        .poll(() => monitor.evaluate((dialog) => !dialog.ownerDocument.fullscreenElement))
        .toBe(true);
      await expect(monitor).toBeVisible();
      await expect(header).toBeVisible();
      await expect(layout).toBeVisible();
      await expect(fullscreen).toBeVisible();
      await expect(close).toBeVisible();
      await expect(selection(0)).toBeVisible();
      await expect(selection(1)).toBeVisible();
      await checkSameVideos('contain');
      await waitForPlayback();
      assert.deepEqual(streamChanges, []);
      return firstStream;
    } finally {
      page.off('request', recordStreamChange);
      await Promise.all(originalVideos.map((video) => video.dispose()));
    }
  }

  try {
    const home = /\/homes\/([^/]+)\/hub/.exec(prefix)?.[1];
    const legacy = home ? 'fcplcn.camera-monitor.' + home : 'fcplcn.camera-monitor';
    await page.evaluate(
      (key) => localStorage.setItem(key, JSON.stringify({ layout: '1', cameras: [] })),
      legacy,
    );
    await reloadCameras();
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), legacy)).toBeNull();
    await open.click();
    await expect(screen).toBeEnabled();
    await expect(screen).toHaveValue('1');
    const rename = monitor.getByRole('button', { name: 'Переименовать экран' });
    const screenName = monitor.getByRole('textbox', { name: 'Название экрана' });
    await rename.click();
    await screenName.fill('  Прихожая  ');
    await monitor.getByRole('button', { name: 'Сохранить название' }).click();
    await expect(screen.locator('option:checked')).toHaveText('1 · Прихожая');
    await expect(layout).toHaveValue('1');
    await screen.selectOption('2');
    await expect(screen.locator('option:checked')).toHaveText('2');
    await expect(layout).toHaveValue('4');
    await selectLayout('9', 9);
    await screen.selectOption('1');
    await expect(layout).toHaveValue('1');
    await selectLayout('4', 4);
    await expect(layout).toHaveValue('4');
    await expect(tiles).toHaveCount(4);
    await expect(selection(0)).toHaveValue('');
    await expect(tile(0).locator('.camera-monitor-empty > svg')).toBeVisible();
    await expect(tile(0).locator('video')).toHaveCount(0);
    await selectLayout('9', 9);
    await selectLayout('focus', 6);
    const [large, upper, lower] = await Promise.all(
      [0, 1, 3].map((index) => tile(index).boundingBox()),
    );
    assert.ok(large && upper && lower);
    assert.ok(large.width > upper.width && large.height > upper.height && upper.x > large.x);
    assert.ok(lower.y >= large.y + large.height && lower.y > upper.y);
    await selectLayout('4', 4);

    const [first] = await Promise.all([start(id), selection(0).selectOption(id)]);
    const [second] = await Promise.all([start(secondId), selection(1).selectOption(secondId)]);
    let firstStream = await streamId(first);
    const secondStream = await streamId(second);
    assert.notEqual(firstStream, secondStream);
    await waitForPlayback();
    await whilePlaying?.({ streamId: firstStream, playback: first.request().postDataJSON() });

    if (playback) {
      const [closed, recovered] = await Promise.all([
        stop(firstStream),
        start(id),
        tile(0).locator('video').dispatchEvent('error'),
      ]);
      assert.equal(closed.status(), 200, await closed.text());
      const recoveredStream = await streamId(recovered);
      assert.notEqual(recoveredStream, firstStream);
      firstStream = recoveredStream;
      await waitForPlayback();

      // Unsupported original codecs require a manual retry, unlike a dropped stream above.
      const [incompatible] = await Promise.all([stop(firstStream), unsupportedVideo(tile(0))]);
      assert.equal(incompatible.status(), 200, await incompatible.text());
      await expect(tile(0).locator('[data-camera-video-state=error]')).toContainText(
        'не поддерживает кодек камеры',
      );
      const [manual] = await Promise.all([
        start(id),
        tile(0).getByRole('button', { name: 'Повторить' }).click(),
      ]);
      firstStream = await streamId(manual);
      await waitForPlayback();
    }

    const [hidden] = await Promise.all([stop(secondStream), selectLayout('1', 1)]);
    assert.equal(hidden.status(), 200, await hidden.text());
    await expect(selection(0)).toHaveValue(id);
    const [shown] = await Promise.all([start(secondId), selectLayout('focus', 6)]);
    const resumedStream = await streamId(shown);
    assert.notEqual(resumedStream, secondStream);
    await expect(selection(1)).toHaveValue(secondId);
    if (screenshot) {
      await waitForPlayback();
      await screenshot();
    }

    firstStream = await checkFullscreen(firstStream);

    await closeStreams([firstStream, resumedStream]);
    await reloadCameras();
    const [reopenedFirst, reopenedSecond] = await Promise.all([
      start(id),
      start(secondId),
      open.click(),
    ]);
    await expect(layout).toHaveValue('focus');
    await expect(screen.locator('option:checked')).toHaveText('1 · Прихожая');
    await expect(tiles).toHaveCount(6);
    await expect(selection(0)).toHaveValue(id);
    await expect(selection(1)).toHaveValue(secondId);
    await closeStreams(await Promise.all([streamId(reopenedFirst), streamId(reopenedSecond)]));

    // A second browser's old grid must not overwrite the two already stored on the hub.
    await page.evaluate(
      ({ legacy, id }) =>
        localStorage.setItem(
          legacy,
          JSON.stringify({ layout: '1', cameras: ['', id, id, 'removed'] }),
        ),
      { legacy, id },
    );
    const [imported] = await Promise.all([
      page.waitForResponse(
        (reply) => reply.url().endsWith(prefix + '/monitor') && reply.request().method() === 'PUT',
      ),
      reloadCameras(),
    ]);
    assert.equal(imported.status(), 200, await imported.text());
    const saved = (await imported.json()).screens;
    assert.equal(saved.find(({ screen }: Fixture) => screen === 1).layout, 'focus');
    assert.equal(saved.find(({ screen }: Fixture) => screen === 1).name, 'Прихожая');
    assert.deepEqual(saved.find(({ screen }: Fixture) => screen === 3).cameras, ['', id, '', '']);
    await open.click();
    await expect(screen).toHaveValue('3');
    await expect(layout).toHaveValue('1');
    await rename.click();
    await screenName.fill('Тест');
    await monitor.getByRole('button', { name: 'Отмена' }).click();
    await expect(screen.locator('option:checked')).toHaveText('3');
    await close.click();
  } finally {
    if (!playback) await page.unroute(statusRoute, pending);
  }
}

/** @brief Select the preview action belonging to one security zone. */
function securityCameraButton(
  scope:
    | import('playwright-core').Page
    | import('playwright-core').FrameLocator
    | import('playwright-core').Locator,
  zoneId: string,
) {
  return scope
    .locator(`[data-item-id="${zoneId}"]`)
    .locator(`[data-security-camera-preview="${zoneId}"]`);
}

/** @brief Check availability and behavior of sensor camera previews. */
async function checkSecurityCameraPreview({
  page,
  scope,
  sensors,
  expect,
  id,
  prefix,
}: {
  page: import('playwright-core').Page;
  scope: import('playwright-core').Page | import('playwright-core').FrameLocator;
  sensors: import('playwright-core').Locator;
  expect: typeof import('@playwright/test').expect;
  id: string;
  prefix: string;
}) {
  for (const zoneId of ['zone-window', 'zone-hatch', 'zone-motion']) {
    const unassigned = securityCameraButton(sensors, zoneId);
    await expect(unassigned.locator('svg')).toBeVisible();
    await expect(unassigned).toBeDisabled();
  }

  const preview = securityCameraButton(sensors, 'zone-door');
  await expect(preview.locator('svg')).toBeVisible();
  await expect(preview).toBeEnabled();
  const copy = sensors.locator('[data-item-id="zone-door"] .equipment-copy');
  await expect(copy.locator('[data-security-camera-preview="zone-door"]')).toHaveCount(1);
  const [buttonBox, copyBox, titleBox] = await Promise.all([
    preview.boundingBox(),
    copy.boundingBox(),
    copy.getByRole('heading').boundingBox(),
  ]);
  assert.ok(buttonBox && copyBox && titleBox);
  assert.ok(Math.abs(buttonBox.y - titleBox.y) <= 1);
  assert.ok(buttonBox.x >= copyBox.x + copyBox.width / 2);
  const snapshot = (query = '') =>
    page.waitForResponse(
      (reply) =>
        reply.request().method() === 'GET' &&
        reply.url().endsWith(`${prefix}/${id}/snapshot${query}`),
    );
  const [opened] = await Promise.all([snapshot(), preview.click()]);
  assert.equal(opened.status(), 200, await opened.text());

  const photo = scope.getByRole('dialog', { name: 'Камера у ворот', exact: true });
  const photoButton = photo.locator('[data-camera-full-photo]');
  await expect(photoButton.locator('img')).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
  const channels = photo.getByRole('combobox', { name: 'Профиль потока' });
  await expect(channels).toHaveValue('2');
  const [switched] = await Promise.all([snapshot('?channel=1'), channels.selectOption('1')]);
  assert.equal(switched.status(), 200, await switched.text());
  await expect(photoButton).toHaveAttribute('aria-busy', 'false');
  const [refreshed] = await Promise.all([snapshot('?channel=1'), photoButton.click()]);
  assert.equal(refreshed.status(), 200, await refreshed.text());
  await photo.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(photo).toBeHidden();
}

/** @brief Verify camera assignment and viewing from the security module. */
async function checkSecurityCamera({
  page,
  scope,
  expect,
  id,
  prefix,
}: {
  page: import('playwright-core').Page;
  scope: import('playwright-core').Page | import('playwright-core').FrameLocator;
  expect: typeof import('@playwright/test').expect;
  id: string;
  prefix: string;
}) {
  await scope.locator('[data-device-id="fcplcn-demo-garage"]').click();
  await scope.locator('[data-module-tab="security"]').click();
  const chooser = scope.locator('[data-security-camera="zone-door"]');
  await expect(chooser.locator(`option[value="${id}"]`)).toHaveCount(1);
  await expect(securityCameraButton(scope, 'zone-door')).toBeDisabled();
  const [saved] = await Promise.all([
    page.waitForResponse(
      (reply) => reply.url().endsWith('/security/cameras') && reply.request().method() === 'PUT',
    ),
    chooser.selectOption(id),
  ]);
  assert.equal(saved.status(), 200, await saved.text());
  assert.equal((await saved.json()).bindings['zone-door'], id);
  await expect(chooser).toHaveValue(id);
  const sensors = scope.locator('[data-module="security"]');
  await checkSecurityCameraPreview({ page, scope, sensors, expect, id, prefix });
  await scope.getByRole('button', { name: 'Все модули', exact: true }).click();
  await expect(securityCameraButton(sensors, 'zone-door')).toBeEnabled();
}

/** @brief Verify security camera access on the tablet dashboard. */
async function checkPultSecurityCamera({
  page,
  scope,
  expect,
  id,
  prefix,
}: {
  page: import('playwright-core').Page;
  scope: import('playwright-core').Page | import('playwright-core').FrameLocator;
  expect: typeof import('@playwright/test').expect;
  id: string;
  prefix: string;
}) {
  await scope.locator('[data-pult-security]').click();
  const dialog = scope.getByRole('dialog', { name: 'Датчики охраны', exact: true });
  const sensors = dialog.locator('[data-security-device="fcplcn-demo-garage"]');
  await expect(sensors.locator('[data-security-camera]')).toHaveCount(0);
  await checkSecurityCameraPreview({ page, scope, sensors, expect, id, prefix });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Назад', exact: true }).click();
  await expect(dialog).toBeHidden();
}

module.exports = {
  addMonitorCamera,
  checkCameraPage,
  checkCameraPlayback,
  checkCameraMonitor,
  checkPultSecurityCamera,
  checkSecurityCamera,
};
