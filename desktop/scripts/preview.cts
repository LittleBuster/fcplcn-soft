/**
 * @file preview.cts
 * @brief Visual regression checks for the simulated Home dashboard.
 */
'use strict';
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');
const root = path.join(__dirname, '..');
const { _electron }: typeof import('@playwright/test') = require('@playwright/test');
(async () => {
  const errors: string[] = [];
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: ['.', '--preview'],
    cwd: root,
  });
  try {
    const p = await app.firstWindow();
    p.setDefaultTimeout(4500);
    p.on('pageerror', (err) => {
      errors.push(err.message);
      console.error(err.message);
    });
    p.on('console', (message) => {
      if (message.type() === 'error') console.error(message.text());
    });
    const click = (sel: string) => p.locator(sel).click();
    const tab = (id: string) => click('nav [data-tab="' + id + '"]');
    const checkScenes = async (selector: string) => {
      const actual = await p.locator(selector).evaluateAll((buttons) =>
        buttons.slice(0, 3).map((button) => {
          const icon = button.querySelector<SVGElement>('svg[data-icon]')!;
          return [button.dataset.sceneColor, icon.dataset.icon, getComputedStyle(icon).color];
        }),
      );
      assert.deepEqual(actual, [
        ['green', 'home', 'rgb(131, 229, 193)'],
        ['red', 'away', 'rgb(255, 171, 174)'],
        ['amber', 'car', 'rgb(241, 209, 148)'],
      ]);
    };
    const shot = async (n: string) => {
      await p.mouse.move(1, 1);
      await p.waitForTimeout(220);
      await p.screenshot({ path: path.join(root, '.artifacts', n + '.png'), scale: 'css' });
      const info = await p.evaluate(() => [
        innerWidth,
        innerHeight,
        ...[
          ...document.querySelectorAll(
            'header,main,.pult-tile,.pult-tile-face,.toolbar,.metric,.quick,.subhead,.tile-window',
          ),
        ]
          .filter(
            (el) =>
              el.scrollWidth > el.clientWidth + 1 ||
              (el.matches('.tile-window,.paged,.pult-tile') &&
                el.scrollHeight > el.clientHeight + 1),
          )
          .map((el) => el.className),
      ]);
      console.log(n, info);
      assert.equal(info.length, 2, 'Переполнение страницы или плитки');
    };
    await p.locator('#login').waitFor();
    await shot('01-login');
    await click('[data-action=demo]');
    await click('[data-demo=owner]');
    await p.locator('.overview').waitFor();
    await shot('02-dashboard');
    await checkScenes('.quick-panel .scene');
    const openGallery = () => click('[data-action=illustration]');
    const selectArt = (id: string) => click('.illustration-choice input[value="' + id + '"]');
    const saveArt = () => click('[data-action=save-illustration]');
    const heroArt = () => p.locator('.hero-art img').getAttribute('src');
    await openGallery();
    assert.equal(await p.locator('[data-action=save-illustration]').isDisabled(), true);
    const gallery = p.locator('.illustration-choice img');
    assert.equal(
      await gallery.count(),
      Object.keys(require('../../cloud/shared/home-illustrations.json')).length,
    );
    await gallery.evaluateAll((images) =>
      Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
    );
    await selectArt('village');
    await shot('16-illustrations');
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1040, 710),
    );
    await p.waitForFunction(() => window.innerWidth === 1040);
    assert.ok(
      await p
        .locator('#dialog')
        .evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight),
      'Галерея не помещается в минимальном окне',
    );
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1344, 886),
    );
    await p.waitForFunction(() => window.innerWidth === 1344);
    await saveArt();
    assert.equal(await heroArt(), 'buildings/village.svg');
    await click('[data-action=homes]');
    await click('[data-object="flat"]');
    assert.equal(await heroArt(), 'buildings/apartment.svg');
    await click('[data-action=homes]');
    await click('[data-object="country"]');
    assert.equal(await heroArt(), 'buildings/village.svg');
    await openGallery();
    await selectArt('office');
    await p.keyboard.press('Escape');
    assert.equal(await heroArt(), 'buildings/village.svg');
    await p.locator('#toast').waitFor({ state: 'hidden', timeout: 6000 });
    await shot('17-village');
    await openGallery();
    await selectArt('house');
    await saveArt();
    assert.equal(await heroArt(), 'house.svg');
    await p.locator('#toast').waitFor({ state: 'hidden', timeout: 6000 });
    const grid = p.locator('.devices:not(.departing)');
    const tile = (kind: string) => grid.locator('[data-controller-kind="' + kind + '"]').first();
    const page = async (n: number) => {
      await p.locator('.tile-window[data-page="' + n + '"]').waitFor();
      await p.locator('.departing').waitFor({ state: 'detached' });
    };
    const slot = (n: number) => grid.locator('[data-slot="' + n + '"]');
    const drag = async (n: number) => {
      const box = await slot(n).locator('.tile-grip').boundingBox();
      assert.ok(box);
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await p.mouse.down();
    };
    const hoverTile = async (n: number) => {
      const box = await slot(n).boundingBox();
      assert.ok(box);
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
    };
    const resize = (w: number, h: number) =>
      app.evaluate(
        ({ BrowserWindow }, [width, height]) =>
          BrowserWindow.getAllWindows()[0].setContentSize(width, height),
        [w, h],
      );
    assert.equal(await tile('lights').locator('[data-icon="light"]').count(), 1);
    assert.equal(await tile('power').locator('[data-pult-phase]').count(), 3);
    assert.match(await tile('thermostats').locator('[data-pult-setpoint]').innerText(), /27/);
    assert.match(await tile('meteo').locator('[data-pult-humidity]').innerText(), /48/);
    assert.equal(await tile('leaks').locator('.leak-sensors li').count(), 2);
    const drop = await tile('leaks').locator('.leak-heading > svg').boundingBox();
    for (const indicator of [
      tile('leaks').locator('.leak-heading > svg'),
      tile('meteo').locator('[data-pult-humidity]'),
    ]) {
      assert.equal(
        await indicator.evaluate((el) => getComputedStyle(el).color),
        'rgb(119, 197, 250)',
      );
    }
    const lamp = await tile('lights').locator('[data-icon="light"]').boundingBox();
    assert.ok(drop && lamp);
    assert.equal(drop.height, lamp.height);
    assert.ok(
      await tile('leaks')
        .locator('.leak-sensors')
        .evaluate((list) => list.clientHeight > 0 && list.scrollHeight <= list.clientHeight + 1),
      'Both leak sensors should fit on the tile',
    );
    assert.equal(await tile('tanks').locator('[data-tank-output]').count(), 2);
    assert.equal(await grid.locator('.pult-tile').count(), 8);
    await click('[data-step-page="1"]');
    await page(2);
    assert.equal(await grid.locator('.pult-tile').count(), 7);
    await shot('11-tiles');
    await p.keyboard.press('ArrowLeft');
    await page(1);
    await p.mouse.move(400, 470);
    await p.mouse.wheel(0, 120);
    await page(2);
    await p.mouse.wheel(-120, 0);
    await page(1);
    // Holding or moving on a device face must not pick it up.
    await hoverTile(0);
    await p.mouse.down();
    await p.waitForTimeout(420);
    await hoverTile(1);
    assert.equal(await p.locator('.drag-label, .picked-up, .drop-target').count(), 0);
    await p.mouse.up();
    assert.equal(await slot(0).getAttribute('data-pult-tile'), 'd0');
    // A drag that is cancelled on the way back must never switch a real channel.
    await drag(0);
    await hoverTile(1);
    await p.keyboard.press('Escape');
    await hoverTile(0);
    await p.mouse.up();
    assert.equal(await slot(0).getAttribute('data-pult-tile'), 'd0');
    assert.equal(await slot(0).locator('[data-pult-command]').getAttribute('aria-pressed'), 'true');
    const frame = await grid.boundingBox();
    assert.ok(frame);
    await drag(0);
    await p.mouse.move(frame.x + frame.width - 10, frame.y + 60, { steps: 10 });
    await page(2);
    await hoverTile(9);
    await p.locator('.drop-target[data-slot="9"]').waitFor();
    await p.screenshot({ path: path.join(root, '.artifacts', '20-drag.png'), scale: 'css' });
    await p.mouse.up();
    await page(2);
    assert.equal(await slot(9).getAttribute('data-pult-tile'), 'd0');
    assert.equal(await slot(9).locator('[data-pult-command]').getAttribute('aria-pressed'), 'true');
    await click('[data-action=homes]');
    await click('[data-object="flat"]');
    await page(1);
    await click('[data-action=homes]');
    await click('[data-object="country"]');
    await page(2);
    assert.equal(await slot(9).getAttribute('data-pult-tile'), 'd0');
    await drag(9);
    await p.mouse.move(frame.x + 10, frame.y + 60, { steps: 8 });
    await page(1);
    await hoverTile(0);
    await p.mouse.up();
    assert.equal(await slot(0).getAttribute('data-pult-tile'), 'd0');
    await click('[data-filter="Свет"]');
    assert.equal(await p.locator('.tile-pager').isHidden(), true);
    await slot(0).focus();
    await p.keyboard.press('Alt+ArrowRight');
    await click('[data-filter="Все"]');
    assert.equal(await slot(0).getAttribute('data-pult-tile'), 'd4');
    assert.equal(await slot(1).getAttribute('data-pult-tile'), 'd1');
    assert.equal(await slot(4).getAttribute('data-pult-tile'), 'd0');
    await click('[data-filter="Свет"]');
    await slot(0).focus();
    await p.keyboard.press('Alt+ArrowRight');
    await click('[data-filter="Все"]');
    await click('[data-page-index="1"]');
    await page(2);
    await tile('heating').locator('[data-pult-floor-temperatures]').click();
    await p.locator('.devices dialog[open] .pult-floor-circuits').first().waitFor();
    assert.equal(await p.locator('.devices dialog[open] .pult-floor-circuits li').count(), 3);
    await shot('15-floor');
    await p.keyboard.press('Escape');
    await p.locator('.devices dialog[open]').waitFor({ state: 'hidden' });
    for (const kind of ['meteo', 'thermostats', 'heating']) {
      await click(kind === 'heating' ? '[data-page-index="1"]' : '[data-page-index="0"]');
      await page(kind === 'heating' ? 2 : 1);
      const history = kind === 'thermostats' ? 'thermostat' : kind;
      await tile(kind)
        .locator('.' + history + '-history-trigger')
        .click();
      const dialog = p.locator('.devices dialog[open]');
      await dialog.locator('svg:not(.icon)').first().waitFor();
      if (kind === 'meteo') await shot('12-meteo');
      if (kind === 'heating') await shot('13-heating');
      if (kind === 'thermostats') await shot('14-thermostat');
      await dialog.getByText('7 дней').click();
      await p.keyboard.press('ArrowRight');
      assert.equal(await dialog.isVisible(), true);
      await dialog.locator('svg:not(.icon)').first().waitFor();
      await p.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
    }
    await p.keyboard.press('ArrowLeft');
    await page(1);
    await tab('thermo');
    await p.locator('.climate-layout').waitFor();
    await shot('03-climate');
    await tab('scenes');
    await shot('04-scenes');
    await checkScenes('.scenes .scene');
    await tab('users');
    await shot('05-access');
    await tab('events');
    await shot('06-events');
    await tab('dashboard');
    await click('[data-action=homes]');
    await shot('07-homes');
    await click('[data-object="flat"]');
    await p.locator('.choose-home').filter({ hasText: 'Квартира' }).waitFor();
    await tab('thermo');
    await p.locator('[data-adjust]').last().click();
    await click('dialog [data-action=confirm]');
    await p.locator('.climate-adjust strong').filter({ hasText: '28 °C' }).waitFor();
    await click('[data-action=profile]');
    await click('dialog [data-action=demo]');
    await click('[data-demo=operator]');
    assert.equal(await p.locator('[data-action=illustration]').count(), 0);
    assert.equal(await p.locator('nav [data-tab=users]').count(), 0);
    await shot('08-user');
    await tile('lights').locator('[data-pult-command]').click();
    await tile('lights').locator('[data-pult-command][aria-pressed=false]').waitFor();
    await click('[data-filter="Климат"]');
    await p.selectOption('#room', { label: 'Ванная' });
    assert.equal(await p.locator('.pult-tile').count(), 1);
    await tile('thermostats').locator('.pult-tile-source').click();
    await click('dialog [data-action=confirm]');
    assert.equal(await p.locator('[data-adjust]').count(), 0);
    await tab('dashboard');
    await click('.quick-panel [data-scene="2"]');
    assert.equal(await p.locator('dialog[open]').count(), 0);
    await p.locator('#toast').filter({ hasText: 'Сценарий выполнен' }).waitFor();
    await tab('scenes');
    assert.equal(await p.locator('[data-scene="0"]').isDisabled(), true);
    await click('[data-scene="3"]');
    assert.equal(await p.locator('dialog[open]').count(), 0);
    await tab('events');
    assert.match(await p.locator('.event').first().innerText(), /Доброе утро/);
    assert.match(await p.locator('.event').nth(1).innerText(), /Готовлюсь/);
    await click('[data-action=profile]');
    await click('dialog [data-action=demo]');
    await click('[data-demo=viewer]');
    assert.equal(await p.locator('[data-action=illustration]').count(), 0);
    await p.locator('.overview').waitFor();
    assert.equal(
      await p
        .locator('[data-pult-command]:enabled, [data-scene]:enabled, [data-tab=users]')
        .count(),
      0,
    );
    await shot('09-viewer');
    await tab('thermo');
    await p.locator('.climate-layout').waitFor();
    assert.equal(await p.locator('[data-adjust]:enabled').count(), 0);
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1040, 710),
    );
    await tab('dashboard');
    await shot('10-compact');
    assert.equal(await grid.locator('.pult-tile').count(), 3);
    await p.keyboard.press('ArrowRight');
    await page(2);
    await resize(1344, 886);
    await page(1);
    assert.equal(await grid.locator('.pult-tile').count(), 8);
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollHeight === window.innerHeight),
      true,
    );
    await p.setViewportSize({ width: 1920, height: 1080 });
    await grid.locator('[data-slot="14"]').waitFor();
    assert.equal(await grid.locator('.pult-tile').count(), 15);
    assert.equal(await p.locator('.tile-pager').isHidden(), true);
    await shot('21-full-hd');
    await p.setViewportSize({ width: 1344, height: 886 });
    await click('[data-action=profile]');
    await click('[data-action=logout]');
    await p.locator('#login').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
