/** @file Exercise the same camera page in the hub and in the cloud iframe. */
'use strict';
const assert = require('node:assert/strict');

async function checkCameraPage({ page, scope, expect, prefix, screenshot }) {
  const credentials = 'camera-browser-test-password';
  const snapshots = [];
  const record = (request) => {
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
    const field = (name) => scope.locator(`[data-camera-field="${name}"]`);
    await expect(field('name')).toHaveValue('Камера у ворот');
    await expect(field('host')).toHaveValue('192.168.10.70');
    await expect(field('password')).toHaveValue('');
    await expect(scope.getByRole('combobox', { name: 'Качество фото' })).toHaveCount(0);
    await expect(scope.getByRole('combobox', { name: 'Качество видео' })).toHaveCount(0);
    await field('username').fill('camera-browser-user');
    await field('password').fill(credentials);
    await scope.locator('[data-camera-profiles]').click();
    await expect(field('channel').locator('option[value="main"]')).toHaveCount(1);
    await field('channel').selectOption('main');
    const [created] = await Promise.all([
      page.waitForResponse(
        (reply) => reply.url().endsWith(prefix) && reply.request().method() === 'POST',
      ),
      scope.locator('[data-camera-save]').click(),
    ]);
    assert.equal(created.status(), 201, await created.text());
    const camera = await created.json();
    assert.equal(camera.settings.hasPassword, true);
    assert.equal(JSON.stringify(camera).includes(credentials), false);
    const tile = scope.locator(`[data-camera-card="${camera.id}"]`);
    const preview = tile.locator('[data-camera-thumbnail]');
    await expect(tile).toContainText('Камера у ворот');
    const photo = preview.locator('img');
    await expect(photo).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
    await expect.poll(() => photo.evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
    assert.equal(snapshots.length, 1);
    await preview.click();
    const viewer = scope.getByRole('dialog', { name: 'Камера у ворот' });
    await expect(viewer).toBeVisible();
    const resolution = await photo.evaluate(
      ({ naturalWidth, naturalHeight }) => `${naturalWidth} × ${naturalHeight}`,
    );
    await expect(viewer.getByText(`Разрешение ${resolution}`, { exact: true })).toBeVisible();
    const chooser = viewer.getByRole('combobox', { name: 'Качество фото' });
    await expect(chooser).toHaveValue('high');
    await screenshot?.();
    const [reduced] = await Promise.all([
      page.waitForResponse((reply) =>
        reply.url().endsWith(`${prefix}/${camera.id}/snapshot?quality=low`),
      ),
      chooser.selectOption('low'),
    ]);
    assert.equal(reduced.status(), 200, await reduced.text());
    await expect(chooser).toBeEnabled();
    const [refresh] = await Promise.all([
      page.waitForResponse((reply) =>
        reply.url().endsWith(`${prefix}/${camera.id}/snapshot?quality=low`),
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
    await scope.locator('[data-camera-refresh-all]').click();
    await expect.poll(() => snapshots.length).toBe(4);
    await expect(preview).toHaveAttribute('aria-busy', 'false');
    assert.equal(new URL(snapshots.at(-1).url()).searchParams.has('quality'), false);

    await tile.locator('[data-camera-settings] summary').click();
    await expect(field('password')).toHaveValue('');
    await expect(scope.getByRole('combobox', { name: 'Качество фото' })).toHaveCount(0);
    await expect(scope.getByRole('combobox', { name: 'Качество видео' })).toHaveCount(0);
    await scope.locator('[data-camera-profiles]').click();
    await expect(field('channel').locator('option[value="sub"]')).toHaveCount(1);
    await field('channel').selectOption('sub');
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
    await expect.poll(() => snapshots.length).toBe(5);
    await expect(photo).toBeVisible();

    await field('protocol').selectOption('rtsp');
    await field('rtspAuthentication').selectOption('query');
    await expect(field('rtspPath')).toHaveValue('/stream{channel0}');
    await field('channel').selectOption('1');
    await field('password').fill(credentials);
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
    assert.equal(settings.channel, '1');
    await expect.poll(() => snapshots.length).toBe(6);
    await expect(photo).toBeVisible();
    return camera.id;
  } finally {
    page.off('request', record);
  }
}

async function checkCameraPlayback({ page, scope, expect, id, prefix }) {
  const tile = scope.locator(`[data-camera-card="${id}"]`);
  const start = () =>
    page.waitForResponse(
      (reply) =>
        reply.url().endsWith(`${prefix}/${id}/stream`) && reply.request().method() === 'POST',
    );
  const stop = (streamId) =>
    page.waitForResponse(
      (reply) =>
        reply.url().endsWith(`/camera-streams/${streamId}`) &&
        reply.request().method() === 'DELETE',
    );
  const [started] = await Promise.all([start(), tile.locator('[data-camera-video]').click()]);
  assert.equal(started.status(), 202, await started.text());
  assert.equal(started.request().postDataJSON().quality, 'high');
  const player = scope.locator('.camera-video-player');
  const viewer = scope.getByRole('dialog', { name: 'Камера у ворот' });
  const chooser = viewer.getByRole('combobox', { name: 'Качество видео' });
  await expect(chooser).toHaveValue('high');
  await expect(player).toHaveAttribute('data-camera-video-state', 'ready', { timeout: 20000 });
  await expect(scope.locator('.camera-video-resolution')).toHaveText('Разрешение 640 × 360');
  await expect
    .poll(() => player.locator('video').evaluate((video) => video.currentTime), { timeout: 15000 })
    .toBeGreaterThan(0);
  const { id: streamId } = await started.json();
  const [replaced, restarted] = await Promise.all([
    stop(streamId),
    start(),
    chooser.selectOption('medium'),
  ]);
  assert.equal(replaced.status(), 200, await replaced.text());
  assert.equal(restarted.status(), 202, await restarted.text());
  assert.equal(restarted.request().postDataJSON().quality, 'medium');
  const { id: newStreamId } = await restarted.json();
  assert.notEqual(newStreamId, streamId);
  await expect(player).toHaveAttribute('data-camera-video-state', 'ready', { timeout: 20000 });
  const [stopped] = await Promise.all([
    stop(newStreamId),
    viewer.getByRole('button', { name: 'Закрыть' }).click(),
  ]);
  assert.equal(stopped.status(), 200, await stopped.text());
  await expect(player).toHaveCount(0);
}

async function checkSecurityCamera({ page, scope, expect, id }) {
  await scope.locator('[data-device-id="fcplcn-demo-garage"]').click();
  await scope.locator('[data-module-tab="security"]').click();
  const chooser = scope.locator('[data-security-camera="zone-door"]');
  await expect(chooser.locator(`option[value="${id}"]`)).toHaveCount(1);
  const [saved] = await Promise.all([
    page.waitForResponse(
      (reply) => reply.url().endsWith('/security/cameras') && reply.request().method() === 'PUT',
    ),
    chooser.selectOption(id),
  ]);
  assert.equal(saved.status(), 200, await saved.text());
  assert.equal((await saved.json()).bindings['zone-door'], id);
  await expect(chooser).toHaveValue(id);
}

module.exports = { checkCameraPage, checkCameraPlayback, checkSecurityCamera };
