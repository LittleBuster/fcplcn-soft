/**
 * @file full-stack.test.ts
 * @brief Public cloud HTTP → PostgreSQL auth → TLS MQTT → hub → virtual PLC, including OTA.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import type { EngineOptions, HubEngine } from '../../hub/src/engine-types.js';
import type { HubSnapshot, SceneDefinition, ScenesSnapshot } from '../../hub/shared/types.js';
import type { ConnectionFleetHistory } from '../../hub/shared/activity.js';
import type { HeatingHistory } from '../../hub/shared/heating-history.js';
import type { MeteoHistory } from '../../hub/shared/meteo-history.js';
import type { ThermostatHistory } from '../../hub/shared/thermostat-history.js';
import {
  cameraPlaylistSegments,
  type CameraArchive,
  type CameraPlaybackProfiles,
  type CameraSnapshot,
  type CameraView,
} from '../../hub/shared/cameras.js';
import { ActivityJournal } from '../../hub/server/activity-journal.js';
import { currentActivity } from '../../hub/server/activity-context.js';
import { startDemoHlsCapture } from '../../hub/server/cameras/capture-rtsp.js';
import { CameraArchiveStorage } from '../../hub/server/cameras/recorder-store.js';
import { HubControl } from '../../hub/server/control.js';
import { dispatchHubRoute } from '../../hub/server/control-routes.js';
import { HubDatabase } from '../../hub/server/database.js';
import { HeatingHistoryStore } from '../../hub/server/heating-history.js';
import { PowerHistoryStore } from '../../hub/server/power-history.js';
import { RuntimeHistoryStore } from '../../hub/server/runtime-history.js';
import { PostgresMeteoHistoryStore } from '../../hub/server/meteo-postgres.js';
import { createMeteoHistoryQuery } from '../../hub/server/meteo-query.js';
import { ThermostatHistoryStore } from '../../hub/server/thermostat-history.js';
import { Scenes } from '../../hub/server/scenes.js';
import { TelegramMenu } from '../../hub/server/telegram/menu.js';
import { HubCloudStore } from '../../hub/server/cloud/store.js';
import { HubCloud } from '../../hub/server/cloud/uplink.js';
import { CloudFirmwareInstaller, type FirmwareJob } from '../../hub/server/cloud/firmware.js';
import { cloudAppImage } from '../../hub/tests/cloud-fixtures.js';
import { CloudDatabase } from '../server/db.js';
import { loadCloudConfig } from '../server/config.js';
import { BrokerAdmin } from '../server/broker.js';
import { CloudBridge } from '../server/bridge.js';
import { CloudHubRepository } from '../server/storage/hubs.js';
import { CloudArtifacts, type ArtifactView } from '../server/artifacts.js';
import { createCloudServer } from '../server/http.js';
import type { CloudSession, HomeView } from '../shared/api.js';
import { CloudTelegramActions } from '../server/telegram/actions.js';

type Data = Record<string, unknown>;
const product = { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' };
const living = 'fcplcn-demo-living';
const monitorSegment = 'segment-00000001.ts';
/** @brief Delay the next end-to-end status sample. */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** @brief Wait for a cross-service state transition within the test deadline. */
async function until(check: () => boolean | Promise<boolean>, message: string, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(40);
  }
  assert.fail(message);
}

test(
  'the real public cloud stack configures and controls its paired hub and installs a verified PLC image',
  { timeout: 90000 },
  async (t) => {
    const env = process.env;
    if (!env.FCPLCN_CLOUD_TEST_DATABASE_URL || !env.FCPLCN_CLOUD_MQTT_URL) {
      t.skip('Requires the isolated PostgreSQL test database and TLS/dynamic-security broker');
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-cloud-full-stack-'));
    const schema = 'cloud_e2e_' + randomBytes(8).toString('hex');
    const adminDb = new CloudDatabase(env.FCPLCN_CLOUD_TEST_DATABASE_URL);
    const db = new CloudDatabase(env.FCPLCN_CLOUD_TEST_DATABASE_URL, { schema });
    const historyDb = new HubDatabase(env.FCPLCN_CLOUD_TEST_DATABASE_URL, { schema });
    const cloudDir = join(directory, 'cloud'),
      hubDir = join(directory, 'hub');
    await Promise.all([mkdir(cloudDir), mkdir(hubDir)]);
    const config = loadCloudConfig({
      ...env,
      FCPLCN_CLOUD_DATABASE_URL: env.FCPLCN_CLOUD_TEST_DATABASE_URL,
      FCPLCN_CLOUD_DATABASE_URL_FILE: '',
      FCPLCN_CLOUD_DATA_DIR: cloudDir,
      FCPLCN_CLOUD_PUBLIC_ORIGIN: 'http://127.0.0.1:4100',
      FCPLCN_CLOUD_ALLOW_INSECURE_LOOPBACK: '1',
      FCPLCN_CLOUD_SETUP_KEY: randomBytes(32).toString('hex'),
      FCPLCN_CLOUD_SETUP_KEY_FILE: '',
      FCPLCN_CLOUD_MASTER_KEY: randomBytes(32).toString('hex'),
      FCPLCN_CLOUD_MASTER_KEY_FILE: '',
    });
    const brokerOptions = {
      brokerUrl: config.brokerUrl,
      username: config.mqttUsername,
      password: config.mqttPassword,
      ca: config.mqttCa,
      publicBrokerUrl: config.publicBrokerUrl,
      publicCa: config.publicMqttCa,
    };
    const broker = new BrokerAdmin(brokerOptions);
    const hubRepository = new CloudHubRepository(db);
    const bridge = new CloudBridge({
      ...brokerOptions,
      requestTimeoutMs: 8000,
      staleAfterMs: 1200,
      authorizeHub: (id) => hubRepository.authorized(id),
      onSnapshot: (id, view) => hubRepository.saveSnapshot(id, view),
    });
    const server = createCloudServer({
      config,
      db,
      product,
      bridge,
      broker,
      mqttReady: () => broker.isReady && bridge.isReady,
      hubRepository,
      artifacts: new CloudArtifacts(cloudDir),
      webDir: cloudDir,
      portalDir: cloudDir,
      plcDir: cloudDir,
    });
    let engine: HubEngine | undefined, scenes: Scenes | undefined, control: HubControl | undefined;
    let uplink: HubCloud | undefined,
      installer: CloudFirmwareInstaller | undefined,
      hubId = '';
    let meteoHistory: PostgresMeteoHistoryStore | undefined;
    let thermostatHistory: ThermostatHistoryStore | undefined;
    let heatingHistory: HeatingHistoryStore | undefined;
    let powerHistory: PowerHistoryStore | undefined;
    let runtimeHistory: RuntimeHistoryStore | undefined;
    let connectionJournal: ActivityJournal | undefined;
    t.after(async () => {
      await installer?.stop();
      await uplink?.stop();
      await control?.close();
      await scenes?.stop();
      await engine?.stop();
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((done) => server.close(() => done()));
      if (hubId) await broker.revoke(hubId).catch(() => {});
      await bridge.stop();
      await broker.stop();
      await Promise.all([
        meteoHistory?.close(),
        thermostatHistory?.close(),
        heatingHistory?.close(),
        powerHistory?.close(),
        runtimeHistory?.close(),
        connectionJournal?.close(),
      ]);
      await historyDb.close();
      await db.close();
      await adminDb.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await adminDb.close();
      await rm(directory, { recursive: true, force: true });
    });
    await adminDb.query(`CREATE SCHEMA ${schema}`);
    await db.migrate();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    assert.equal((await fetch(origin + '/health')).status, 200);
    assert.equal((await fetch(origin + '/ready')).status, 503);
    await broker.start();
    assert.equal(broker.isReady, true);
    assert.equal((await fetch(origin + '/ready')).status, 503);
    await bridge.start();
    assert.equal(bridge.isReady, true);
    assert.equal((await fetch(origin + '/ready')).status, 200);
    function client() {
      let cookie = '',
        csrf = '';
      return {
        async call(path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') {
          return fetch(origin + '/api/v1' + path, {
            method,
            headers: {
              Origin: origin,
              ...(cookie ? { Cookie: cookie } : {}),
              ...(csrf ? { 'X-FCPLCN-CSRF': csrf } : {}),
              ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            ...(data === undefined ? {} : { body: JSON.stringify(data) }),
          });
        },
        async remember(response: Response) {
          const data = (await response.json()) as CloudSession;
          cookie = response.headers.get('set-cookie')?.split(';')[0] || '';
          csrf = data.csrfToken || '';
          return data;
        },
        async upload(path: string, image: Buffer) {
          return fetch(origin + '/api/v1' + path, {
            method: 'POST',
            headers: {
              Origin: origin,
              Cookie: cookie,
              'X-FCPLCN-CSRF': csrf,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(image.length),
            },
            body: Uint8Array.from(image),
          });
        },
      };
    }
    const owner = client(),
      anonymous = client();
    assert.equal((await anonymous.call('/homes')).status, 401);
    const setup = await owner.call('/auth/setup', {
      setupKey: config.setupKey,
      email: 'owner@e2e.example.test',
      name: 'Владелец дома',
      password: 'E2E-owner-password-123',
    });
    assert.equal(setup.status, 201);
    await owner.remember(setup);
    const created = await owner.call('/homes', { name: 'Полный испытательный дом' });
    assert.equal(created.status, 201);
    const home = (await created.json()) as HomeView;
    const root = '/homes/' + home.id,
      hub = root + '/hub';
    const codeResponse = await owner.call(root + '/pairing', {});
    assert.equal(codeResponse.status, 201);
    const { code } = (await codeResponse.json()) as { code: string };

    // The demo engine is already built by the hub suite. Its PLC-only fixtures stay out of cloud production bundles.
    const { createEngine } = (await import(
      pathToFileURL(resolve('../hub/dist/src/engine.js')).href
    )) as {
      createEngine(options: EngineOptions): HubEngine;
    };
    engine = createEngine({
      product,
      mode: 'demo',
      demoDataDir: hubDir,
      brokerUrl: 'mqtt://127.0.0.1:1',
      clientId: 'fcplcn-full-stack-' + schema,
      staleAfterMs: 45000,
      commandTimeoutMs: 8000,
      labels: {},
      onLabelsChanged() {},
      activity: { context: currentActivity },
    });
    await engine.start();
    scenes = new Scenes(engine, { directory: hubDir, demo: true });
    meteoHistory = await PostgresMeteoHistoryStore.open(historyDb, hubDir);
    thermostatHistory = await ThermostatHistoryStore.open(historyDb);
    heatingHistory = await HeatingHistoryStore.open(historyDb);
    powerHistory = await PowerHistoryStore.open(historyDb);
    runtimeHistory = await RuntimeHistoryStore.open(historyDb);
    connectionJournal = await ActivityJournal.open(historyDb);
    const snapshotChannels: string[] = [];
    const monitorCaptures: string[] = [];
    control = new HubControl({
      engine,
      scenes,
      product,
      mode: 'demo',
      recordingsDir: join(hubDir, 'recordings'),
      cameraBackend: {
        async listChannels() {
          return [
            { id: 'main', name: 'Основной поток' },
            { id: 'sub', name: 'Дополнительный поток' },
            { id: 'offline', name: 'Недоступный поток' },
          ];
        },
        capture: (source, signal) => {
          snapshotChannels.push(source.channel);
          return readFile(new URL('../../hub/server/assets/camera-demo.jpg', import.meta.url), {
            signal,
          });
        },
        async stream(source, output, signal) {
          if (source.channel === 'offline')
            throw new Error('Test camera cannot start this profile');
          if (source.host.startsWith('192.168.11.')) {
            monitorCaptures.push(source.host + '/' + source.channel);
            // This branch exercises nine real media relays without running nine demo encoders.
            const packet = Buffer.alloc(188);
            packet[0] = 0x47;
            packet[1] = Number(source.host.split('.').at(-1));
            await writeFile(join(output, monitorSegment), packet);
            await writeFile(
              join(output, 'index.m3u8'),
              `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n${monitorSegment}\n`,
            );
            await delay(60_000, undefined, { signal, ref: false });
            return;
          }
          await startDemoHlsCapture(output, signal);
        },
      },
      meteoHistory: createMeteoHistoryQuery(
        meteoHistory,
        (id) => engine?.snapshot().devices.find((device) => device.id === id),
        () => undefined,
      ),
      thermostatHistory: thermostatHistory.query.bind(thermostatHistory),
      heatingHistory: heatingHistory.query.bind(heatingHistory),
      powerHistory: powerHistory.query.bind(powerHistory),
      runtimeHistory: runtimeHistory.query.bind(runtimeHistory),
      connectionOutages: connectionJournal.readConnectionOutages.bind(connectionJournal),
    });
    await control.metrics.collect();
    const store = new HubCloudStore(hubDir, true);
    uplink = new HubCloud(store, control, { allowInsecureLoopback: true, publishIntervalMs: 100 });
    installer = new CloudFirmwareInstaller({
      control,
      origin: () => store.publicConfig().url,
      hubId: () => store.publicConfig().hubId,
      isActive: () => uplink!.snapshot().status.state === 'online',
      connection: () => uplink!.sessionId(),
      dataDir: hubDir,
    });
    control.setFirmware(installer);
    await uplink.pair({ url: origin, code, name: 'Полный испытательный хаб' });
    hubId = store.publicConfig().hubId;
    assert.ok(hubId);
    await until(
      () => bridge.snapshot(hubId).online && bridge.snapshot(hubId).snapshot?.devices.length === 3,
      'Paired TLS hub never became online',
    );
    t.diagnostic(
      'Owner enrollment, one-use HTTP pairing and individually authenticated TLS uplink succeeded',
    );
    assert.equal(
      (
        await anonymous.call('/hubs/claim', {
          code,
          installationId: randomBytes(24).toString('hex'),
        })
      ).status,
      404,
    );
    const overview = await owner.call(hub + '/overview');
    assert.equal(overview.status, 200);
    const live = (await overview.json()) as HubSnapshot;
    assert.equal(live.devices.length, 3);
    if (env.FCPLCN_TEST_HLS_PLAYBACK === '1') {
      const recording = { enabled: true, channel: 'sub', retentionDays: 2, folder: 'Вход' };
      const created = await owner.call(hub + '/cameras', {
        name: 'Камера HLS',
        host: '192.168.10.25',
        protocol: 'onvif',
        onvifPort: 80,
        rtspPort: 554,
        rtspPath: '',
        channel: 'main',
        username: 'test',
        password: 'test-camera',
        recording,
      });
      assert.equal(created.status, 201, await created.clone().text());
      const camera = (await created.json()) as CameraView;
      assert.deepEqual(camera.settings?.recording, recording);
      assert.equal(camera.settings?.profiles, undefined);
      const cameraPath = `${hub}/cameras/${camera.id}`;
      const profiles = await owner.call(cameraPath + '/profiles');
      assert.equal(profiles.status, 200, await profiles.clone().text());
      const available = (await profiles.json()) as CameraPlaybackProfiles;
      assert.equal(available.channel, 'main');
      assert.deepEqual(
        available.profiles.map(({ id }) => id),
        ['main', 'sub', 'offline'],
      );
      const shot = await owner.call(cameraPath + '/snapshot?channel=sub');
      assert.equal(shot.status, 200, await shot.clone().text());
      assert.match(((await shot.json()) as CameraSnapshot).jpeg, /^\/9j\//);
      assert.deepEqual(snapshotChannels, ['sub']);

      const telegram = new CloudTelegramActions(home.id, {
        bridge,
        activeHub: (homeId) => server.pairing.active(homeId),
      });
      const menu = new TelegramMenu(telegram.actions);
      const signal = AbortSignal.timeout(8000);
      const telegramChat = {
        chatId: '123456789',
        name: 'Испытательный чат',
        permitted: () => true,
        signal,
        resetMenus: () => menu.clear(),
      };
      await telegram.withChat(telegramChat, async () => {
        const press = (label: string) =>
          menu.handle(telegramChat.chatId, label, telegramChat.permitted, signal);
        const root = await press('/start');
        const cameras = root.reply_markup.keyboard?.flat().find((button) => /Камеры/u.test(button));
        assert.ok(cameras);
        const list = await press(cameras);
        const button = list.reply_markup.keyboard
          ?.flat()
          .find((label) => label.includes(camera.name));
        assert.ok(button);
        const photo = (await press(button)).cameraPhoto;
        assert.equal(photo?.caption, `📷 ${camera.name}`);
        assert.deepEqual(
          photo?.photo,
          await readFile(new URL('../../hub/server/assets/camera-demo.jpg', import.meta.url)),
        );
      });
      assert.deepEqual(snapshotChannels, ['sub', 'main']);

      const wrongChannel = await owner.call(cameraPath + '/stream', { channel: 'offline' });
      assert.equal(wrongChannel.status, 202, await wrongChannel.clone().text());
      const failedId = ((await wrongChannel.json()) as { id: string }).id;
      const failurePath = `${hub}/camera-streams/${failedId}`;
      // The hub reports a terminal error after retrying the live capture.
      await until(
        async () => {
          const status = await owner.call(failurePath + '/status');
          if (status.status !== 503) return false;
          assert.match(await status.text(), /Проверьте подключение и канал/);
          return true;
        },
        'The cloud did not receive the hub camera startup failure',
        22000,
      );
      assert.equal((await owner.call(failurePath, {}, 'DELETE')).status, 200);

      const started = await owner.call(cameraPath + '/stream', { channel: 'sub', allowHevc: true });
      assert.equal(started.status, 202, await started.clone().text());
      const { id } = (await started.json()) as { id: string };
      const stream = `${hub}/camera-streams/${id}`;
      await until(
        async () => {
          const status = await owner.call(stream + '/status');
          return status.ok && ((await status.json()) as { ready: boolean }).ready;
        },
        'Cloud did not receive an HLS playlist from the paired hub over HTTP',
        18000,
      );
      const playlist = await owner.call(stream + '/index.m3u8');
      assert.equal(playlist.status, 200);
      assert.equal(playlist.headers.get('cache-control'), 'no-store');
      const filenames = cameraPlaylistSegments(new Uint8Array(await playlist.arrayBuffer()));
      const segment = await owner.call(stream + '/' + filenames.at(-1));
      assert.equal(segment.status, 200);
      assert.equal(new Uint8Array(await segment.arrayBuffer())[0], 0x47);
      assert.equal((await anonymous.call(stream + '/index.m3u8')).status, 401);

      const from = Date.now() - 3_600_000;
      const to = from + 7_200_000;
      const archive = `${hub}/cameras/${camera.id}/archive?from=${from}&to=${to}`;
      let archiveAt: number | undefined;
      await until(
        async () => {
          const reply = await owner.call(archive);
          if (!reply.ok) return false;
          const { intervals } = (await reply.json()) as CameraArchive;
          if (!intervals.length) return false;
          archiveAt = intervals[0].startAt + 500;
          return true;
        },
        'The cloud did not see a recorded fragment while live viewing was open',
        20000,
      );
      const selected = await owner.call(`${hub}/cameras/${camera.id}/stream`, { archiveAt });
      assert.equal(selected.status, 202, await selected.clone().text());
      const archiveStream = `${hub}/camera-streams/${((await selected.json()) as { id: string }).id}`;
      await until(
        async () => {
          const status = await owner.call(`${archiveStream}/status`);
          return status.ok && ((await status.json()) as { ready: boolean }).ready;
        },
        'The cloud did not receive an HLS playlist for the chosen archive time',
        18000,
      );
      const recorded = await owner.call(archiveStream + '/index.m3u8');
      assert.equal(recorded.status, 200);
      const [recordedName] = cameraPlaylistSegments(new Uint8Array(await recorded.arrayBuffer()));
      const fragment = await owner.call(`${archiveStream}/${recordedName}`);
      assert.equal(fragment.status, 200);
      assert.equal(new Uint8Array(await fragment.arrayBuffer())[0], 0x47);

      assert.ok(archiveAt !== undefined);
      const archiveFile = `${hub}/cameras/${camera.id}/archive-download?at=${archiveAt}`;
      assert.equal((await anonymous.call(archiveFile)).status, 401);
      const archiveStorage = new CameraArchiveStorage(join(hubDir, 'recordings'));
      const [source] = await archiveStorage.clips(camera.id, archiveAt, archiveAt + 1);
      assert.ok(source);
      const expectedDownload = await readFile(source.path);
      const downloaded = await owner.call(archiveFile);
      assert.equal(downloaded.status, 200);
      assert.equal(downloaded.headers.get('content-type'), 'video/mp2t');
      assert.equal(downloaded.headers.get('content-length'), String(expectedDownload.length));
      assert.match(downloaded.headers.get('content-disposition') ?? '', /^attachment;.*\.ts"?$/i);
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), expectedDownload);

      assert.equal((await owner.call(archiveStream, {}, 'DELETE')).status, 200);
      assert.equal((await owner.call(stream + '/index.m3u8')).status, 200);
      const removed = await owner.call(
        `${hub}/cameras/${camera.id}`,
        { baseRevision: camera.revision },
        'DELETE',
      );
      assert.equal(removed.status, 200, await removed.clone().text());
      assert.deepEqual(await archiveStorage.clips(camera.id, from, to), []);
      await assert.rejects(readFile(source.path), { code: 'ENOENT' });
      assert.equal((await owner.call(archiveFile)).status, 404);
      assert.equal((await owner.call(stream, {}, 'DELETE')).status, 200);
      assert.equal((await owner.call(stream + '/index.m3u8')).status, 404);
      t.diagnostic('The paired hub relayed a time-selected recording and live HLS in parallel.');
      t.diagnostic(
        'The paired hub delivered the complete source fragment as an authenticated download.',
      );
    }
    const powerSource = 'fcplcn-demo-utility';
    const powerRoute = `${hub}/devices/${powerSource}/service/controllers/power`;
    const heatingRoute = `${hub}/devices/${living}/service/controllers/heating`;
    const powerSettings = await owner.call(powerRoute);
    assert.equal(powerSettings.status, 200);
    const power = (await powerSettings.json()) as { revision: number; items: Data[] };
    const sourceResources = (await (
      await owner.call(`${hub}/devices/${powerSource}/service/controllers`)
    ).json()) as { resources: { id: string; kind: string; ownerController: string | null }[] };
    const freeInput = sourceResources.resources.find(
      ({ kind, ownerController }) => kind === 'input' && !ownerController,
    );
    assert.ok(freeInput, 'Source PLC has an unassigned input for the test power line');
    const items = power.items.map(({ id, name, phaseCount, inputIds, notify }) => ({
      id,
      name,
      phaseCount,
      inputIds,
      notify,
    }));
    const line = {
      id: 'e2e-boiler-line',
      name: 'Питание котла',
      phaseCount: 1,
      inputIds: [freeInput.id],
      notify: true,
    };
    const powerDraft = { baseRevision: power.revision, enabled: true, items: [...items, line] };
    const powerSaved = await owner.call(powerRoute, powerDraft);
    assert.equal(powerSaved.status, 200, await powerSaved.clone().text());
    const persistedPower = (await powerSaved.json()) as { revision: number };
    const powerAgain = (await (await owner.call(powerRoute)).json()) as { items: Data[] };
    assert.deepEqual(powerAgain.items.find(({ id }) => id === line.id)?.phasePresent, [true]);
    assert.equal(powerAgain.items.find(({ id }) => id === line.id)?.notify, true);

    const meteoRoute = `${hub}/devices/${living}/service/controllers/meteo`;
    let meteo!: {
      revision: number;
      items: (Data & { devices: { address: string; temperatureC: number | null }[] })[];
    };
    // The virtual OneWire scan can still be in progress when the hub comes online.
    await until(async () => {
      const settings = await owner.call(meteoRoute);
      assert.equal(settings.status, 200);
      meteo = (await settings.json()) as typeof meteo;
      return meteo.items.some(({ id, devices }) => id === 'temp-floor' && devices.length > 0);
    }, 'The virtual OneWire bus did not finish its initial scan');
    const supply = meteo.items.find(({ id }) => id === 'temp-floor');
    assert.ok(supply);
    const returnProbe = supply.devices.find(({ address }) => address !== supply.address);
    assert.ok(returnProbe, 'A second DS18B20 is available on the virtual controller bus');
    assert.equal(typeof returnProbe.temperatureC, 'number');
    assert.notEqual(returnProbe.temperatureC, 26.2);
    const meteoSaved = await owner.call(meteoRoute, {
      baseRevision: meteo.revision,
      enabled: true,
      items: [
        ...meteo.items.map(({ id, name, portId, sensorType, address }) => ({
          id,
          name,
          portId,
          sensorType,
          address,
        })),
        {
          id: 'e2e-boiler-return',
          name: 'Обратка котла',
          portId: supply.portId,
          sensorType: 'onewire',
          address: returnProbe.address,
        },
      ],
    });
    assert.equal(meteoSaved.status, 200, await meteoSaved.text());

    const powerLineId = `${powerSource}/${line.id}`;
    async function readHeating() {
      const response = await owner.call(heatingRoute);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as {
        revision: number;
        remotePowerLines: { id: string; name: string }[];
        boilerProtection: { powerLineId: string };
        boilerProtectionState: string;
        pumpOnDelaySeconds: number | null;
        pumpOffDelaySeconds: number;
        supplyTemperatureC: number | null;
        returnTemperatureC: number | null;
        pumpSupplyTemperatureC: number | null;
        pumpReturnTemperatureC: number | null;
        floorProbes: { thermostatId: string; meteoId: string }[];
      };
    }
    await until(
      async () => (await readHeating()).remotePowerLines.some(({ id }) => id === powerLineId),
      'Remote Power line did not reach the private Heating editor',
    );
    const heating = await readHeating();
    const floorCircuit = {
      id: 'thermo-floor',
      name: 'Тёплый пол',
      temperatureC: returnProbe.temperatureC,
    };
    const heatingDraft = {
      baseRevision: heating.revision,
      enabled: false,
      boilerRelayId: 'rly-0/14',
      pumpRelayId: 'rly-0/15',
      floorThermostatIds: [floorCircuit.id],
      airThermostatIds: [],
      valveOpenDelaySeconds: 30,
      pumpOnDelaySeconds: 7,
      pumpOffDelaySeconds: 25,
      supplyMeteoId: 'temp-floor',
      returnMeteoId: 'e2e-boiler-return',
      pumpSupplyMeteoId: 'temp-floor',
      pumpReturnMeteoId: 'e2e-boiler-return',
      floorProbes: [{ thermostatId: floorCircuit.id, meteoId: 'e2e-boiler-return' }],
      boilerProtection: {
        targetC: 60,
        deltaC: 10,
        delaySeconds: 30,
        restartOffSeconds: 5,
        restart: false,
        notify: false,
        powerLineId,
      },
    };
    const heatingSaved = await owner.call(heatingRoute, heatingDraft);
    assert.equal(heatingSaved.status, 200, await heatingSaved.clone().text());
    const heatingAgain = await readHeating();
    assert.equal(heatingAgain.pumpOnDelaySeconds, 7);
    assert.equal(heatingAgain.pumpOffDelaySeconds, 25);
    assert.equal(heatingAgain.boilerProtection.powerLineId, powerLineId);
    assert.equal(heatingAgain.supplyTemperatureC, 26.2);
    assert.equal(heatingAgain.pumpSupplyTemperatureC, 26.2);
    assert.deepEqual(heatingAgain.floorProbes, heatingDraft.floorProbes);
    await until(
      async () => (await readHeating()).pumpReturnTemperatureC === returnProbe.temperatureC,
      'The configured return probe never produced a fresh sample at the pump',
    );
    const powerDisabled = await owner.call(powerRoute, {
      ...powerDraft,
      baseRevision: persistedPower.revision,
      enabled: false,
    });
    assert.equal(powerDisabled.status, 200, await powerDisabled.clone().text());
    await until(
      async () => (await readHeating()).boilerProtectionState === 'power-unavailable',
      'Heating did not suspend its guard when the remote Power module became unavailable',
    );
    const disabledPower = (await powerDisabled.json()) as { revision: number };
    const powerRestored = await owner.call(powerRoute, {
      ...powerDraft,
      baseRevision: disabledPower.revision,
    });
    assert.equal(powerRestored.status, 200, await powerRestored.text());
    t.diagnostic(
      'Power and Heating GET/POST crossed the paired TLS uplink, including pump timing and remote power guard.',
    );
    const command = await owner.call(hub + '/devices/' + living + '/commands', {
      controller: 'sockets',
      itemId: 'socket-tv',
      value: false,
    });
    assert.equal(command.status, 200);
    assert.equal(((await command.json()) as { status: string }).status, 'applied');
    const telegram = new CloudTelegramActions(home.id, {
      bridge,
      activeHub: (homeId) => server.pairing.active(homeId),
    });
    const telegramCommand = await telegram.withChat(
      {
        chatId: '123456789',
        name: 'Испытательный чат',
        permitted: () => true,
        signal: AbortSignal.timeout(8000),
        resetMenus() {},
      },
      () => telegram.actions.command(living, 'sockets', 'socket-tv', false),
    );
    assert.equal(telegramCommand.status, 'applied');
    assert.deepEqual(
      engine.snapshot().commands.find(({ id }) => id === telegramCommand.id)?.actor,
      {
        source: 'telegram',
        id: '123456789',
        name: 'Испытательный чат',
      },
    );
    const tankService = hub + '/devices/fcplcn-demo-utility/service/controllers/tanks';
    for (const enabled of [false, true]) {
      const permission = await owner.call(hub + '/devices/fcplcn-demo-utility/commands', {
        controller: 'tanks',
        itemId: 'tank-water',
        value: enabled,
      });
      assert.equal(permission.status, 200);
      assert.equal(((await permission.json()) as { status: string }).status, 'applied');
      const response = await owner.call(tankService);
      assert.equal(response.status, 200);
      const row = ((await response.json()) as { items: Data[] }).items[0];
      assert.equal(row.enabled, enabled);
      if (!enabled) {
        assert.equal(row.pumpActual, false);
        assert.equal(row.valveActual, false);
        assert.equal(row.levelPct, null);
      }
    }
    await until(() => {
      const module = engine!.snapshot().devices.find((d) => d.id === 'fcplcn-demo-utility')!
        .controllers.tanks!;
      const row = (module.data.items as Data[])[0];
      return row.levelPct === 50 && row.pumpActual === true && row.valveActual === true;
    }, 'Tank outputs did not resume their independent local decisions');
    t.diagnostic(
      'Tank monitoring SET crossed HTTP/TLS/hub with confirmed OFF and independent local drain/fill recovery',
    );
    const irrigation = hub + '/devices/fcplcn-demo-utility/service/controllers/irrigation';
    for (const enabled of [true, false]) {
      const command = await owner.call(hub + '/devices/fcplcn-demo-utility/commands', {
        controller: 'irrigation',
        itemId: 'irrigation-garden',
        value: enabled,
      });
      assert.equal(command.status, 200, await command.text());
      const settings = await owner.call(irrigation);
      assert.equal(settings.status, 200);
      const rule = ((await settings.json()) as { items: Data[] }).items[0];
      assert.equal(rule.enabled, enabled);
      assert.equal(rule.tankId, 'tank-water');
      assert.deepEqual(rule.days, [1, 3, 5]);
      if (!enabled) assert.equal(rule.actual, false);
    }
    const service = hub + '/devices/' + living + '/service';
    const socketResponse = await owner.call(service + '/controllers/sockets');
    assert.equal(socketResponse.status, 200);
    const sockets = (await socketResponse.json()) as { revision: number; items: Data[] };
    assert.equal(sockets.items.find((row) => row.id === 'socket-tv')?.actual, false);
    const savedSockets = await owner.call(service + '/controllers/sockets', {
      baseRevision: sockets.revision,
      enabled: true,
      items: [
        ...sockets.items.map(({ id, name, relayId, inputId }) => ({ id, name, relayId, inputId })),
        { id: 'cloud-socket', name: 'Розетка из облака', relayId: 'rly-0/13', inputId: 'in-0/10' },
      ],
    });
    assert.equal(savedSockets.status, 200);
    assert.equal(
      (
        await owner.call(hub + '/devices/' + living + '/commands', {
          controller: 'sockets',
          itemId: 'cloud-socket',
          value: true,
        })
      ).status,
      200,
    );
    const privateSecret = 'e2e-private-wifi-' + randomBytes(16).toString('hex');
    const plcConfig = (await owner
      .call(service + '/config')
      .then((response) => response.json())) as Data;
    const savedConfig = await owner.call(service + '/config', {
      baseRevision: plcConfig.revision,
      device: { name: 'PLC настроен из облака' },
      wifi: { sta: { ssid: 'FCPLCn-E2E', password: privateSecret } },
    });
    assert.equal(savedConfig.status, 200);
    const backupResponse = await owner.call(service + '/config/backup');
    assert.equal(backupResponse.status, 200);
    const backup = await backupResponse.text();
    assert.ok(
      backup.includes(privateSecret),
      'Only the direct private backup contains the configured credential',
    );
    const sceneResponse = await owner.call(hub + '/scenes', {
      name: 'Вечер из облака',
      description: 'Испытательное действие',
      schedule: { enabled: true, time: '18:30', days: [1, 3, 5], timeZone: 'UTC' },
      actions: [
        {
          id: 'evening',
          deviceId: living,
          controller: 'lights',
          itemId: 'light-evening',
          value: true,
        },
        {
          id: 'utility-light',
          deviceId: 'fcplcn-demo-utility',
          controller: 'lights',
          itemId: 'light-utility',
          value: true,
        },
      ],
    });
    assert.equal(sceneResponse.status, 201);
    const scene = (await sceneResponse.json()) as SceneDefinition;
    const schedulePath = hub + '/scenes/' + scene.id + '/schedule';
    const paused = await owner.call(
      schedulePath,
      { baseRevision: scene.revision, enabled: false },
      'PUT',
    );
    assert.equal(paused.status, 200);
    await until(async () => {
      const snapshot = (await (await owner.call(hub + '/overview')).json()) as HubSnapshot;
      return (
        snapshot.scenes.definitions.find((item) => item.id === scene.id)?.schedule?.paused === true
      );
    }, 'Schedule pause did not reach the cloud overview');
    assert.equal((await owner.call(hub + '/scenes/' + scene.id + '/run', {})).status, 202);
    await until(async () => {
      const response = await owner.call(hub + '/scenes');
      const snapshot = (await response.json()) as ScenesSnapshot;
      return snapshot.runs.some((run) => run.sceneId === scene.id && run.status === 'completed');
    }, 'Explicit cloud scene was not confirmed by its PLC');
    t.diagnostic(
      'Confirmed output control, relay/input assignment, private configuration/backup and multi-action scene RPC succeeded',
    );

    const invitation = await owner.call(root + '/invites', {
      email: 'viewer@e2e.example.test',
      role: 'viewer',
      securityControl: false,
    });
    assert.equal(invitation.status, 201);
    const { token } = (await invitation.json()) as { token: string };
    const viewer = client();
    const accepted = await viewer.call('/invites/accept', {
      token,
      email: 'viewer@e2e.example.test',
      name: 'Наблюдатель',
      password: 'E2E-viewer-password-123',
    });
    assert.equal(accepted.status, 200);
    await viewer.remember(accepted);
    if (env.FCPLCN_TEST_HLS_PLAYBACK === '1') {
      const ownerHub = control;
      const monitors = await Promise.all(
        Array.from({ length: 9 }, async (_, index) => {
          const host = `192.168.11.${index + 10}`;
          const camera = await dispatchHubRoute(ownerHub, 'POST', '/cameras', {
            name: 'Камера монитора ' + (index + 1),
            host,
            protocol: 'onvif',
            onvifPort: 80,
            rtspPort: 554,
            rtspPath: '',
            channel: 'sub',
            username: '',
          });
          assert.equal(camera.status, 201);
          const { id } = camera.data as CameraView;
          const path = `/cameras/${id}/stream`;
          const local = await dispatchHubRoute(ownerHub, 'POST', path);
          assert.equal(local.status, 202);
          return { path, host, localId: (local.data as { id: string }).id };
        }),
      );
      const viewers = await Promise.all(
        monitors.map(async ({ path }) => {
          const [first, second] = await Promise.all([
            viewer.call(hub + path, {}),
            owner.call(hub + path, {}),
          ]);
          assert.equal(first.status, 202, await first.clone().text());
          assert.equal(second.status, 202, await second.clone().text());
          const a = (await first.json()) as { id: string };
          const b = (await second.json()) as { id: string };
          assert.notEqual(a.id, b.id);
          return {
            viewerPath: `${hub}/camera-streams/${a.id}`,
            ownerPath: `${hub}/camera-streams/${b.id}`,
          };
        }),
      );
      await until(async () => {
        const statuses = await Promise.all(
          viewers.map(({ viewerPath }) => viewer.call(viewerPath + '/status')),
        );
        return (
          await Promise.all(
            statuses.map(
              async (response) =>
                response.ok && ((await response.json()) as { ready: boolean }).ready,
            ),
          )
        ).every(Boolean);
      }, 'The cloud did not relay all nine monitor cameras with the LAN monitor open');
      assert.deepEqual(monitorCaptures.sort(), monitors.map(({ host }) => host + '/sub').sort());
      await Promise.all(
        viewers.map(async ({ viewerPath, ownerPath }, index) => {
          const { localId, host } = monitors[index];
          const filename = '/' + monitorSegment;
          const local = await ownerHub.cameras.streams.media(localId, monitorSegment);
          assert.equal(local[1], Number(host.split('.').at(-1)));
          assert.equal((await owner.call(viewerPath + filename)).status, 404);
          const remote = await viewer.call(viewerPath + filename);
          assert.equal(remote.status, 200);
          assert.deepEqual(Buffer.from(await remote.arrayBuffer()), local);
          assert.equal((await viewer.call(viewerPath, {}, 'DELETE')).status, 200);
          const remaining = await owner.call(ownerPath + filename);
          assert.equal(remaining.status, 200);
          assert.deepEqual(Buffer.from(await remaining.arrayBuffer()), local);
          assert.equal((await owner.call(ownerPath, {}, 'DELETE')).status, 200);
          assert.deepEqual(await ownerHub.cameras.streams.media(localId, monitorSegment), local);
          assert.equal(
            (await dispatchHubRoute(ownerHub, 'DELETE', `/camera-streams/${localId}`)).status,
            200,
          );
        }),
      );
      t.diagnostic(
        'Nine LAN views and two cloud accounts reused one capture per configured camera channel.',
      );
    }
    await until(async () => {
      const response = await viewer.call(hub + '/overview');
      assert.equal(response.status, 200);
      const snapshot = (await response.json()) as HubSnapshot;
      const power = snapshot.devices.find(({ id }) => id === powerSource)?.monitoring?.power;
      const heating = snapshot.devices.find(({ id }) => id === living)?.monitoring?.heating;
      if (!power?.fresh || !heating?.fresh) return false;
      assert.equal(power.enabled, true);
      assert.deepEqual(
        power.items.find(({ id }) => id === line.id),
        {
          id: line.id,
          name: line.name,
          phasePresent: [true],
        },
      );
      assert.deepEqual(heating, {
        fresh: true,
        enabled: false,
        sceneControl: true,
        revision: heatingAgain.revision,
        boilerAssigned: true,
        pumpAssigned: true,
        boilerActual: false,
        pumpActual: false,
        supplyTemperatureC: 26.2,
        returnTemperatureC: returnProbe.temperatureC,
        pumpSupplyTemperatureC: 26.2,
        pumpReturnTemperatureC: returnProbe.temperatureC,
        floorTemperatures: [floorCircuit],
      });
      return true;
    }, 'Power and Heating monitoring did not reach the Cloud viewer');
    assert.equal((await viewer.call(service + '/config')).status, 403);
    for (const [route, draft] of [
      [powerRoute, powerDraft],
      [heatingRoute, heatingDraft],
    ] as const) {
      assert.equal((await viewer.call(route)).status, 403);
      assert.equal((await viewer.call(route, draft)).status, 403);
    }
    const operatorEmail = 'operator@e2e.example.test';
    const operatorInvitation = await owner.call(root + '/invites', {
      email: operatorEmail,
      role: 'operator',
      securityControl: false,
    });
    assert.equal(operatorInvitation.status, 201);
    const operator = client();
    const operatorAccepted = await operator.call('/invites/accept', {
      token: ((await operatorInvitation.json()) as { token: string }).token,
      email: operatorEmail,
      name: 'Оператор',
      password: 'E2E-operator-password-123',
    });
    assert.equal(operatorAccepted.status, 200);
    await operator.remember(operatorAccepted);
    assert.equal((await operator.call(hub + '/overview')).status, 200);
    for (const [route, draft] of [
      [powerRoute, powerDraft],
      [heatingRoute, heatingDraft],
    ] as const) {
      assert.equal((await operator.call(route)).status, 403);
      assert.equal((await operator.call(route, draft)).status, 403);
    }
    assert.equal(
      (
        await viewer.call(hub + '/devices/' + living + '/commands', {
          controller: 'sockets',
          itemId: 'socket-tv',
          value: true,
        })
      ).status,
      403,
    );
    assert.equal((await viewer.call(hub + '/scenes/' + scene.id + '/run', {})).status, 403);
    assert.equal(
      (await viewer.call(schedulePath, { baseRevision: scene.revision + 1, enabled: true }, 'PUT'))
        .status,
      403,
    );
    const other = (await owner
      .call('/homes', { name: 'Другой дом' })
      .then((response) => response.json())) as HomeView;
    assert.equal((await viewer.call('/homes/' + other.id)).status, 404);

    const observed = engine.snapshot().devices.find(({ id }) => id === living);
    assert.ok(observed);
    const meteoReport = observed.controllers.meteo;
    assert.ok(meteoReport?.fresh);
    await meteoHistory.record(living, meteoReport.data, meteoReport.receivedAt);
    thermostatHistory.observeDevice(observed);
    heatingHistory.observeDevice(observed, false);
    const sampleAt = Date.now() - 4000;
    for (const uptimeMs of [1000, 2000, 3000]) {
      const receivedAt = new Date(sampleAt + uptimeMs).toISOString();
      const active = uptimeMs > 1000;
      powerHistory.record(
        powerSource,
        'Щит',
        {
          bootId: 'test-boot',
          uptimeMs,
          enabled: true,
          items: [
            {
              id: line.id,
              name: line.name,
              inputIds: line.inputIds,
              notify: true,
              phasePresent: [active],
              phaseAlarms: [!active],
            },
          ],
        },
        receivedAt,
        1,
      );
      runtimeHistory.record(living, 1, {
        kind: 'sockets',
        fresh: true,
        receivedAt,
        data: {
          bootId: 'test-boot',
          uptimeMs,
          enabled: true,
          items: [
            {
              id: 'socket-tv',
              name: 'Телевизор',
              relayId: 'rly-0/1',
              available: true,
              actual: active,
            },
          ],
        },
      });
    }
    powerHistory.observe(engine.snapshot());
    const outage = {
      id: randomUUID(),
      deviceId: living,
      deviceName: observed.name,
      offlineAt: new Date(Date.now() - 180_000).toISOString(),
      onlineAt: new Date(Date.now() - 120_000).toISOString(),
      reason: 'timeout' as const,
    };
    connectionJournal.outageChanged(outage);

    const meteoChart = `/devices/${living}/meteo/temp-floor/history`;
    const thermostatChart = `/devices/${living}/thermostats/thermo-floor/history`;
    const heatingChart = `/devices/${living}/heating/history`;
    const powerChart = `/devices/${powerSource}/power/${line.id}/history`;
    const runtimeChart = `/devices/${living}/runtime/history`;
    const deviceConnection = `/devices/${living}/connection-history`;
    const fleetConnection = '/devices/connection-history';
    const resources = hub + '/system/metrics?period=week';
    for (const account of [viewer, operator])
      assert.equal((await account.call(resources)).status, 403);
    const metrics = await owner.call(resources);
    assert.equal(metrics.status, 200, await metrics.clone().text());
    const report = (await metrics.json()) as { period: string; current: { diskTotal: number } };
    assert.equal(report.period, 'week');
    assert.ok(report.current.diskTotal > 0);
    const liveMetrics = await owner.call(hub + '/system/metrics?period=live');
    assert.equal(liveMetrics.status, 200, await liveMetrics.clone().text());
    const liveReport = (await liveMetrics.json()) as {
      period: string;
      intervalMs: number;
      current: { diskTotal: number };
    };
    assert.equal(liveReport.period, 'live');
    assert.equal(liveReport.intervalMs, 2000);
    assert.equal(liveReport.current.diskTotal, report.current.diskTotal);
    const histories = [
      meteoChart,
      thermostatChart,
      heatingChart,
      powerChart,
      runtimeChart,
      deviceConnection,
      fleetConnection,
    ];
    for (const route of histories) {
      const path = hub + route;
      assert.equal((await anonymous.call(`${path}?period=week`)).status, 401);
      assert.equal((await viewer.call(`/homes/${other.id}/hub${route}?period=week`)).status, 404);
      assert.equal((await owner.call(path, { period: 'day' }, 'POST')).status, 404);
      for (const [session, period, query] of [
        [owner, 'day', ''],
        [viewer, 'day', '?period=day'],
        [viewer, 'week', '?period=week'],
        [operator, 'week', '?period=week'],
      ] as const) {
        const reply = await session.call(path + query);
        assert.equal(reply.status, 200, await reply.clone().text());
        const chart = (await reply.json()) as
          | MeteoHistory
          | ThermostatHistory
          | HeatingHistory
          | ConnectionFleetHistory
          | NonNullable<Awaited<ReturnType<PowerHistoryStore['query']>>>
          | NonNullable<Awaited<ReturnType<RuntimeHistoryStore['query']>>>;
        assert.equal(chart.period, period);
        if ('from' in chart)
          assert.equal(
            Date.parse(chart.to) - Date.parse(chart.from),
            (period === 'day' ? 24 : 168) * 3_600_000,
          );
        if (route === meteoChart) {
          const meteo = chart as MeteoHistory;
          assert.equal(meteo.points.length, period === 'day' ? 24 : 168);
          assert.ok(meteo.points.some(({ temperatureC }) => temperatureC === 26.2));
        } else if (route === thermostatChart) {
          const thermostat = chart as ThermostatHistory;
          assert.equal(thermostat.thermostatName, 'Тёплый пол');
          assert.ok(thermostat.points.some(({ temperatureC }) => temperatureC === 26.2));
        } else if (route === heatingChart) {
          const heating = chart as HeatingHistory;
          assert.ok(heating.points.some(({ pumpSupplyC }) => pumpSupplyC === 26.2));
          assert.deepEqual(heating.circuits, [{ id: floorCircuit.id, name: floorCircuit.name }]);
        } else if (route === powerChart) {
          assert.ok('truncated' in chart);
          assert.deepEqual(
            chart.intervals.map((i) => i.phases),
            [[false], [true]],
          );
        } else if (route === runtimeChart) {
          assert.ok('outputs' in chart);
          assert.deepEqual(chart.outputs, [
            {
              kind: 'sockets',
              name: 'Телевизор',
              id: 'socket-tv',
              observedMs: 2000,
              onMs: 1000,
              starts: 1,
            },
          ]);
        } else {
          const connection = chart as ConnectionFleetHistory;
          assert.deepEqual(connection.outages, [outage]);
          if (route === fleetConnection)
            assert.ok(connection.devices.some(({ id }) => id === living));
          else assert.equal(Object.hasOwn(connection, 'devices'), false);
        }
      }
    }
    for (const query of [
      '?period=',
      '?period=month',
      '?period=day&period=week',
      '?period=day&path=/devices/fcplcn-demo-living/service/config',
    ])
      assert.equal((await viewer.call(hub + heatingChart + query)).status, 400);
    assert.equal((await viewer.call(hub + heatingChart + '/extra?period=week')).status, 404);
    assert.equal((await viewer.call(hub + '/scenes?period=ignored&extra=1')).status, 200);
    t.diagnostic(
      'All seven heating, thermostat, meteo, power, runtime and connection history requests crossed TLS for Cloud roles.',
    );

    const image = env.FCPLCN_CLOUD_TEST_FIRMWARE
      ? await readFile(env.FCPLCN_CLOUD_TEST_FIRMWARE)
      : cloudAppImage(32768);
    assert.equal((await viewer.upload(root + '/firmware', image)).status, 403);
    const upload = await owner.upload(root + '/firmware', image);
    assert.equal(upload.status, 201);
    const artifact = (await upload.json()) as ArtifactView;
    assert.equal(artifact.size, image.length);
    const installation = root + '/firmware/' + artifact.id + '/install';
    const beforeInstall = (await (await owner.call(hub + '/overview')).json()) as HubSnapshot;
    const target = beforeInstall.devices.find((device) => device.id === living)!;
    const approved = {
      deviceId: living,
      expectedBootId: target.bootId,
      expectedConnectionGeneration: target.connectionGeneration,
    };
    assert.ok(approved.expectedBootId && approved.expectedConnectionGeneration);
    assert.equal(
      (await owner.call(installation, { ...approved, expectedBootId: 'stale' })).status,
      409,
    );
    assert.equal(
      (await owner.call(installation, { ...approved, expectedConnectionGeneration: 0 })).status,
      409,
    );
    const install = await owner.call(installation, approved);
    assert.equal(install.status, 202);
    const { jobId } = (await install.json()) as { jobId: string };
    let completed: FirmwareJob | undefined;
    await until(
      async () => {
        const response = await owner.call(root + '/firmware/jobs/' + jobId);
        assert.equal(response.status, 200);
        const { job } = (await response.json()) as { job: FirmwareJob };
        if (job.state === 'failed' || job.state === 'unknown')
          assert.fail('OTA did not confirm boot: ' + job.error);
        if (job.state === 'completed') completed = job;
        return Boolean(completed);
      },
      'Cloud firmware job never confirmed its new image and partition',
      45000,
    );
    assert.equal(completed?.progress, 100);
    const running = (await owner
      .call(service + '/firmware')
      .then((response) => response.json())) as Data;
    assert.equal(running.imageId, artifact.imageId);
    assert.equal(running.version, artifact.version);
    const afterConfig = (await owner
      .call(service + '/config')
      .then((response) => response.json())) as Data;
    assert.equal((afterConfig.device as Data).name, 'PLC настроен из облака');
    assert.equal((afterConfig.wifi as { sta: Data }).sta.ssid, 'FCPLCn-E2E');
    const afterSockets = (await owner
      .call(service + '/controllers/sockets')
      .then((response) => response.json())) as { items: Data[] };
    assert.ok(
      afterSockets.items.some((row) => row.id === 'cloud-socket' && row.relayId === 'rly-0/13'),
    );
    t.diagnostic(
      'Raw HTTP firmware upload → one-use artifact download → LAN chunking → verified new boot completed; PLC settings survived',
    );

    await until(async () => {
      const row = (await db.query('SELECT snapshot FROM cloud_hubs WHERE id=$1', [hubId])).rows[0];
      return Boolean(row?.snapshot);
    }, 'Public telemetry checkpoint missing');
    const discovery = hub + '/plc-discovery';
    const network = { address: '192.0.2.1', subnet: '192.0.2.0/24' };
    assert.deepEqual(await (await owner.call(discovery + '/network')).json(), network);
    const scan = await owner.call(discovery + '/scan', {});
    assert.equal(scan.status, 200);
    const found = (await scan.json()) as {
      subnet: string;
      devices: { deviceId: string; ip: string }[];
    };
    assert.equal(found.subnet, network.subnet);
    const { deviceId, ip } = found.devices[0];
    const add = discovery + '/add';
    assert.equal((await viewer.call(add, { deviceId, ip })).status, 403);
    assert.equal(
      (await owner.call(add, { deviceId, ip, username: 'admin', password: privateSecret })).status,
      422,
    );
    assert.equal((await owner.call(add, { deviceId, ip })).status, 202);
    await until(
      () =>
        bridge
          .snapshot(hubId)
          .snapshot?.devices.some((item) => item.id === deviceId && item.online) === true,
      'Discovered PLC did not come online after enrollment',
    );
    t.diagnostic(
      'A remote admin discovered and paired a virtual PLC through its own hub over TLS.',
    );
    const history = await owner.call(root + '/history').then((response) => response.text());
    const persisted = JSON.stringify(
      (await db.query('SELECT snapshot FROM cloud_hubs WHERE id=$1', [hubId])).rows,
    );
    assert.equal(history.includes(privateSecret), false);
    assert.equal(persisted.includes(privateSecret), false);
    assert.equal(JSON.stringify(bridge.snapshot(hubId)).includes(privateSecret), false);
    assert.equal(
      (await db.query("SELECT 1 FROM cloud_audit WHERE home_id=$1 AND status='pending'", [home.id]))
        .rowCount,
      0,
    );

    await uplink.stop();
    await until(
      () => !bridge.snapshot(hubId).online,
      'Cloud did not expire disconnected hub state',
    );
    const offlineHistory = await viewer.call(`${hub}${heatingChart}?period=week`);
    assert.equal(offlineHistory.status, 503);
    assert.match(await offlineHistory.text(), /График недоступен/);
    const commandCount = engine.snapshot().commands.length;
    assert.equal(
      (
        await owner.call(hub + '/devices/' + living + '/commands', {
          controller: 'sockets',
          itemId: 'socket-tv',
          value: true,
        })
      ).status,
      503,
    );
    const offline = (await owner
      .call(hub + '/overview')
      .then((response) => response.json())) as HubSnapshot;
    assert.equal(offline.devices.find((device) => device.id === living)?.online, false);
    const stalePower = offline.devices.find(({ id }) => id === powerSource)?.monitoring?.power;
    const staleHeating = offline.devices.find(({ id }) => id === living)?.monitoring?.heating;
    assert.equal(stalePower?.fresh, false);
    assert.deepEqual(stalePower.items.find(({ id }) => id === line.id)?.phasePresent, [null]);
    assert.equal(staleHeating?.fresh, false);
    assert.equal(staleHeating.boilerActual, null);
    assert.equal(staleHeating.pumpActual, null);
    assert.equal(staleHeating.supplyTemperatureC, null);
    assert.equal(staleHeating.returnTemperatureC, null);
    assert.equal(staleHeating.pumpSupplyTemperatureC, null);
    assert.equal(staleHeating.pumpReturnTemperatureC, null);
    assert.deepEqual(staleHeating.floorTemperatures, [{ ...floorCircuit, temperatureC: null }]);
    uplink.start();
    await until(() => bridge.snapshot(hubId).online, 'Hub did not recover its outbound connection');
    await sleep(150);
    assert.equal(
      engine.snapshot().commands.length,
      commandCount,
      'An offline cloud command was never queued or replayed',
    );
    const revoked = await owner.call(root + '/hubs/' + hubId, {}, 'DELETE');
    assert.equal(revoked.status, 200);
    assert.equal(bridge.snapshot(hubId).online, false);
    assert.equal(
      (
        await owner.call(hub + '/devices/' + living + '/commands', {
          controller: 'sockets',
          itemId: 'socket-tv',
          value: true,
        })
      ).status,
      503,
    );
    assert.ok(
      (await db.query('SELECT revoked_at FROM cloud_hubs WHERE id=$1', [hubId])).rows[0].revoked_at,
    );
    await bridge.stop();
    assert.equal((await fetch(origin + '/ready')).status, 503);
    assert.equal((await fetch(origin + '/health')).status, 200);
    t.diagnostic(
      'Viewer/tenant isolation, private-data boundaries, offline no-replay and individual hub revocation succeeded',
    );
  },
);
