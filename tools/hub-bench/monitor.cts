/**
 * @file monitor.cts
 * @brief Measure memory use and frame progress during browser camera benchmarks.
 */
'use strict';

// Only emit fixed metric names, counters and stage codes. No page contents, URLs or IDs.
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const { execFileSync }: typeof import('node:child_process') = require('node:child_process');
const {
  setTimeout: sleep,
}: typeof import('node:timers/promises') = require('node:timers/promises');
import type { Browser, Page, CDPSession, BrowserContext } from 'playwright-core';
interface Frame {
  time: number;
  frames: number;
  dropped: number;
}
interface Sample {
  now: number;
  cpu: Map<number, number>;
  videos: Frame[];
}
type Metric = keyof Frame;
interface Camera {
  id: string;
  name: string;
  settings: { channel: string; recording: { channel: string } };
}
interface Screen {
  screen: number;
  cameras: string[];
  layout: string;
  revision: number;
}
const emit = (event: string, data: object) =>
  console.log(JSON.stringify({ event, ts: Date.now(), ...data }));
const round = (value: number) => Math.round(value * 100) / 100;
let browser: Browser, page: Page;
let stage = 'origin';
let closing = false;
let failedRequests = 0;
let streamStarts = 0;

/** @brief Sum resident memory for the monitored browser processes. */
function browserRSS(pids: number[]) {
  // Debian slim has no ps. /proc and macOS ps both report resident KiB.
  if (process.platform === 'linux') {
    let kib = 0;
    for (const id of pids) {
      try {
        const status = readFileSync('/proc/' + id + '/status', 'utf8');
        kib += Number(status.match(/^VmRSS:\s*(\d+)/m)?.[1] || 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; // Process exited while sampling.
      }
    }
    return kib;
  }
  return execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' })
    .trim()
    .split(/\s+/)
    .reduce((sum, value) => sum + Number(value), 0);
}

// totalVideoFrames also counts frames discarded before display. Check each tile
// separately so healthy neighbours cannot hide a frozen camera.
/** @brief Count video tiles whose decoded frames progressed since the previous sample. */
function advancingTiles(videos: Frame[], previous: Frame[]) {
  return videos.filter((v, i) => {
    const before = previous[i];
    if (!before || v.time - before.time <= 0.5) return false;
    const frames = v.frames - before.frames;
    const dropped = v.dropped - before.dropped;
    return dropped >= 0 && frames > dropped;
  }).length;
}

/** @brief Collect one interval of browser process and playback counters. */
async function sample(cdp: CDPSession, previous?: Sample) {
  const view = await page.evaluate(() => {
    const grid = document.querySelector('dialog.camera-monitor')!;
    const videos = Array.from(grid.querySelectorAll('video'), (video) => {
      const quality = video.getVideoPlaybackQuality();
      return {
        time: video.currentTime,
        frames: quality.totalVideoFrames,
        dropped: quality.droppedVideoFrames,
        playing: !video.paused && video.currentTime > 0 && video.readyState >= 2 && !video.error,
        hd: video.videoWidth === 1280 && video.videoHeight === 720,
      };
    });
    return { videos, fullscreen: !!document.fullscreenElement && !document.hidden };
  });
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  const cpu = new Map(processInfo.map((p) => [p.id, p.cpuTime]));
  const now = performance.now();
  const rss = browserRSS([...cpu.keys()]);
  if (!rss) throw Error();
  if (previous) {
    const dt = (now - previous.now) / 1000;
    let used = 0;
    for (const [id, seconds] of cpu)
      used += Math.max(0, seconds - (previous.cpu.get(id) ?? seconds));
    const delta = (video: Frame, i: number, key: Metric) =>
      Math.max(0, video[key] - (previous.videos[i]?.[key] ?? 0));
    const { videos, fullscreen } = view;
    const playing = videos.filter((v) => v.playing).length;
    const advancing = advancingTiles(videos, previous.videos);
    const hd = videos.filter((v) => v.hd).length;
    const total = (key: Metric) => videos.reduce((sum, v, i) => sum + delta(v, i, key), 0);
    emit('sample', {
      cpuPct: round((used * 100) / dt),
      rssMiB: round(rss / 1024),
      playing,
      advancing,
      hd,
      dt: round(dt),
      frames: total('frames'),
      dropped: total('dropped'),
      failedRequests,
      streamStarts,
      fullscreen,
    });
    if (stage === 'waiting' && fullscreen && playing === 9 && advancing === 9 && hd === 9) {
      stage = 'monitor';
      emit('monitor-ready', { playing, advancing, hd, fullscreen });
    }
  }
  return { now, cpu, videos: view.videos };
}

/** @brief Open the camera dashboard in an isolated browser context. */
async function setup(context: BrowserContext, origin: string) {
  stage = 'login';
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Логин', { exact: true }).fill('admin');
  await page.getByLabel('Пароль', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Войти в хаб' }).click();
  const later = page.locator('[data-password-setup]').getByRole('button', { name: 'Позже' });
  const cameras = page.locator('[data-nav="cameras"]');
  await later.or(cameras).first().waitFor();
  if (await later.isVisible()) await later.click();
  await cameras.waitFor();

  stage = 'fixtures';
  const api = async (path: string, data?: object) => {
    const response = await context.request.fetch(origin + '/api/v1/cameras' + path, {
      method: data ? 'PUT' : 'GET',
      data,
      headers: { Origin: origin, Referer: origin + '/' },
      maxRedirects: 0,
    });
    if (!response.ok()) throw Error();
    return response.json();
  };
  // Never overwrite a layout unless these are exactly the benchmark fixtures.
  const list = ((await api('')).cameras as Camera[]).sort((a, b) => a.name.localeCompare(b.name));
  if (
    list.length !== 16 ||
    list.some(
      (c, i) =>
        c.name !== 'Camera ' + String(i + 1).padStart(2, '0') ||
        c.settings.channel !== '2' ||
        c.settings.recording.channel !== '1',
    )
  )
    throw Error();
  const ids = list.slice(0, 9).map((c) => c.id);
  stage = 'layout';
  const screen = ((await api('/monitor')).screens as Screen[]).find((s) => s.screen === 1);
  if (screen?.layout !== '9' || ids.some((id, i) => screen.cameras[i] !== id)) {
    await api('/monitor', {
      screen: 1,
      baseRevision: screen?.revision ?? 0,
      layout: '9',
      cameras: ids,
    });
  }
  await cameras.click();
  await page.locator('[data-camera-monitor]').click();
  await page.locator('[data-camera-monitor-tile="8"]').waitFor();
  await page.locator('[data-camera-monitor-fullscreen]').click();
  await page.waitForFunction(() => !!document.fullscreenElement);
}

/** @brief Start the child process used by the current simulation or benchmark. */
async function launch() {
  const url = new URL(process.argv[2]);
  const local = url.hostname === '127.0.0.1' && Number(url.port) >= 1024;
  if (
    url.protocol !== 'http:' ||
    url.href !== url.origin + '/' ||
    (!local && url.origin !== 'http://hub:3000')
  )
    throw Error();
  stage = 'chromium';
  const { chromium } = require('playwright-core');
  browser = await chromium.launch({
    executablePath: process.env.BENCH_CHROMIUM || undefined,
    handleSIGINT: false,
    handleSIGTERM: false,
    args: [
      '--window-size=1920,1080',
      '--enable-gpu',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
  });
  browser.on('disconnected', () => void finish(1));
  const cdp = await browser.newBrowserCDPSession();
  // Debian Chromium reserves 87 px of the window for its UI even in headless mode.
  // Playwright's headless shell on macOS already uses the whole requested window.
  const context = await browser.newContext({
    viewport: process.env.BENCH_CHROMIUM ? { width: 1920, height: 1080 } : null,
  });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  stage = 'h264';
  const h264 = await page.evaluate(() =>
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.4D401F"'),
  );
  emit('browser', { version: browser.version(), h264 });
  if (!h264) throw Error();
  page.on('request', (req) => {
    if (req.url().endsWith('/stream') && req.method() === 'POST') streamStarts++;
  });
  page.on('response', (resp) => {
    if (resp.status() >= 400) failedRequests++;
  });
  page.on('requestfailed', (req) => {
    if (req.failure()?.errorText !== 'net::ERR_ABORTED') failedRequests++;
  });
  await setup(context, url.origin);
  stage = 'waiting';
  let previous;
  while (!closing) {
    const start = performance.now();
    previous = await sample(cdp, previous);
    await sleep(Math.max(0, start + 5000 - performance.now()));
  }
}

/** @brief Close benchmark resources before reporting the requested exit code. */
async function finish(code: number) {
  if (closing) return;
  closing = true;
  if (code) emit('fatal', { stage });
  const force = setTimeout(() => process.exit(code), 5000);
  await page
    ?.evaluate(() =>
      document
        .querySelector<HTMLButtonElement>(
          '.camera-monitor .camera-monitor-actions button:last-child',
        )
        ?.click(),
    )
    .catch(() => {});
  await sleep(250);
  await browser?.close().catch(() => {});
  clearTimeout(force);
  process.exit(code);
}

if (require.main === module) {
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => void finish(0));
  launch().catch(() => finish(1));
}
module.exports = { advancingTiles };
