/**
 * @file board_setup_checks.cjs
 * @brief Exercise the first-run browser pages with an isolated setup HTTP fixture.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { defaultProfiles } = require('../../simulator/service.cjs');

const base = path.resolve(__dirname, '../..');
const product = JSON.parse(fs.readFileSync(path.resolve(base, '../config/product.json')));
const waveshare = 'waveshare-lcd-4';

async function checkBoardSetup({ browser, artifacts }) {
  const csrf = 'f'.repeat(32);
  const options = defaultProfiles
    .map(
      ({ boardId, boardName }) =>
        `<option value="${boardId}" data-image="/boards/${boardId}.svg">${boardName}</option>`,
    )
    .join('');
  const render = (name, error = '') =>
    fs
      .readFileSync(path.join(base, 'setup_web', name), 'utf8')
      .replaceAll('__PRODUCT_NAME__', product.name)
      .replace('__SETUP_TOKEN__', csrf)
      .replace('__SETUP_ERROR__', error)
      .replace('__BOARD_OPTIONS__', options);
  const loginForms = [];
  const boardForms = [];
  const send = (res, code, body, type = 'text/html; charset=utf-8') => {
    res.writeHead(code, {
      'Content-Type': type,
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(body);
  };
  const server = http.createServer(async (req, res) => {
    const signedIn = req.headers.cookie === 'setup=test';
    const asset = req.url.match(/^\/boards\/([a-z0-9-]+)\.svg$/);
    if (req.method === 'GET') {
      if (req.url === '/') return send(res, 200, render(signedIn ? 'board.html' : 'login.html'));
      if (req.url === '/setup.css')
        return send(res, 200, render('setup.css'), 'text/css; charset=utf-8');
      if (req.url === '/favicon.svg')
        return send(
          res,
          200,
          fs.readFileSync(path.join(base, 'web', 'favicon.svg')),
          'image/svg+xml',
        );
      if (signedIn && req.url === '/setup.js')
        return send(res, 200, render('setup.js'), 'application/javascript; charset=utf-8');
      if (signedIn && asset && defaultProfiles.some((profile) => profile.boardId === asset[1]))
        return send(
          res,
          200,
          fs.readFileSync(path.join(base, 'web', 'board-art', `${asset[1]}.svg`)),
          'image/svg+xml',
        );
    }
    if (req.method === 'POST' && (req.url === '/login' || req.url === '/setup')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const fields = Object.fromEntries(new URLSearchParams(raw));
      if (req.url === '/login') {
        loginForms.push(fields);
        if (fields.token !== csrf || fields.username !== 'admin' || fields.password !== '')
          return send(res, 401, render('login.html', 'Неверный логин или пароль.'));
        res.writeHead(303, {
          Location: '/',
          'Set-Cookie': 'setup=test; HttpOnly; SameSite=Strict',
        });
        return res.end();
      }
      if (signedIn && fields.token === csrf) {
        boardForms.push(fields);
        return send(res, 200, 'Модель сохранена.', 'text/plain; charset=utf-8');
      }
    }
    return send(res, 404, 'Not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const icon = page.locator('head link[rel="icon"]');
    assert.equal(await icon.getAttribute('href'), '/favicon.svg');
    const favicon = await context.request.get(new URL('/favicon.svg', page.url()).href);
    assert.equal(favicon.status(), 200);
    assert.equal(favicon.headers()['content-type'], 'image/svg+xml');
    const username = page.getByLabel('Логин');
    const password = page.getByLabel('Пароль');
    const signIn = page.getByRole('button', { name: 'Войти', exact: true });
    const model = page.getByRole('combobox', { name: 'Модель платы' });
    const save = page.getByRole('button', { name: 'Сохранить и перезагрузить' });

    assert.equal(await username.inputValue(), 'admin');
    assert.equal(await password.inputValue(), '');
    assert.equal(await page.locator('form').count(), 1);
    assert.equal(await model.count(), 0);
    await password.fill('wrong');
    await signIn.click();
    await page.getByRole('alert').filter({ hasText: 'Неверный логин или пароль.' }).waitFor();
    assert.equal(await model.count(), 0);

    await password.fill('');
    await signIn.click();
    await model.waitFor();
    assert.equal(await icon.getAttribute('href'), '/favicon.svg');
    assert.deepEqual(loginForms.at(-1), { token: csrf, username: 'admin', password: '' });
    assert.equal(await model.inputValue(), '');
    const placeholder = page.locator('#board-preview-placeholder');
    await placeholder.waitFor({ state: 'visible' });
    await save.click();
    assert.equal(boardForms.length, 0);
    for (const { boardId, boardName } of defaultProfiles) {
      await model.selectOption({ label: boardName });
      const image = page.getByRole('img', { name: boardName, exact: true });
      await image.waitFor();
      await placeholder.waitFor({ state: 'hidden' });
      assert.equal(await model.inputValue(), boardId);
      assert.equal(await image.getAttribute('src'), `/boards/${boardId}.svg`);
      assert.equal(await image.evaluate((img) => img.complete && img.naturalWidth > 0), true);
      const pictureBounds = await image.boundingBox();
      const selectBounds = await model.boundingBox();
      assert.ok(pictureBounds.y + pictureBounds.height <= selectBounds.y);
    }
    await model.selectOption(waveshare);
    await page.getByRole('img', { name: 'WAVESHARE-LCD-4' }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    if (artifacts) {
      fs.mkdirSync(artifacts, { recursive: true });
      await page.screenshot({ path: path.join(artifacts, 'first-board-waveshare-mobile.png') });
      await page.setViewportSize({ width: 1120, height: 810 });
      await page.screenshot({ path: path.join(artifacts, 'first-board-waveshare-desktop.png') });
    }
    await save.click();
    await page.getByText('Модель сохранена.').waitFor();
    assert.deepEqual(boardForms, [{ token: csrf, boardId: waveshare }]);
    assert.deepEqual(errors, []);
    console.log('FCPLCn first-boot browser checks passed: login, model illustrations and save.');
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { checkBoardSetup };
