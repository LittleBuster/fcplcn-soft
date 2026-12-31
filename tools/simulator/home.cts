/**
 * @file home.cts
 * @brief Launch Home against the private simulator and transfer control after sign-in.
 */
'use strict';

// Drive only the development window's sign-in. Control then passes to the user.
const { readFileSync, writeFileSync }: typeof import('node:fs') = require('node:fs');
const { join }: typeof import('node:path') = require('node:path');
const { createRequire }: typeof import('node:module') = require('node:module');

const desktop = join(__dirname, '../../desktop');
const fromDesktop = createRequire(join(desktop, 'package.json'));
const { _electron }: Pick<typeof import('playwright-core'), '_electron'> =
  fromDesktop('@playwright/test');
const dir = process.env.FCPLCN_SIM_DIR!;
const preview = process.argv.includes('--preview');
let app: import('playwright-core').ElectronApplication | undefined;
let stopping = false;

/** @brief Close the development window and stop the simulator sign-in session. */
async function close() {
  stopping = true;
  if (app) await app.close().catch(() => {});
}

/** @brief Launch Home with the temporary profile and wait for automatic sign-in. */
async function start() {
  const args = ['.', '--user-data-dir=' + join(dir, 'profile')];
  if (preview) args.push('--preview');
  app = await _electron.launch({ executablePath: fromDesktop('electron'), args, cwd: desktop });
  if (stopping) return close();
  const page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  if (preview) {
    await page.locator('[data-action=demo]').click();
    await page.locator('[data-demo=owner]').waitFor();
  } else {
    const { origin, user, password, cert } = JSON.parse(
      readFileSync(process.env.FCPLCN_SIM_READY!, 'utf8'),
    );
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1' || url.origin !== origin)
      throw new Error('Для деморежима требуется локальное HTTPS-подключение.');
    await app.evaluate((_, pem) => {
      process.getBuiltinModule('tls').setDefaultCACertificates([pem]);
    }, cert);
    const field = (name: string) => page.locator('#login [name=' + name + ']');
    await field('origin').fill(origin);
    await field('username').fill(user);
    await field('password').fill(password);
    await field('remember').uncheck();
    await page.locator('#login [type=submit]').click();
    await page.locator('.overview, [data-object]').first().waitFor();
  }
  writeFileSync(join(dir, 'home.ready'), 'ok');
}

process.once('SIGTERM', close);
process.once('SIGINT', close);
start().catch(async (error) => {
  if (!stopping) {
    console.error('Не удалось открыть Home.', error.message);
    process.exitCode = 1;
    await close();
  }
});
