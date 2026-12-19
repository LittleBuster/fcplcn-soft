/** @file Linux hub entrypoint: local web/API service and independent MQTT transport. */
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createEngine } from '../src/engine.js';
import type { Product } from '../shared/types.js';
import { engineOptions, loadConfig, type HubConfig } from './config.js';
import { LabelStore } from './storage.js';
import { PlcMqttAccounts } from './plc-mqtt.js';
import { createHubServer, createPanel } from './http.js';
import { Sessions } from './auth.js';
import { HubBackups } from './backup/service.js';
import type { BackupEndpoint } from './backup/http.js';
import { Scenes } from './scenes.js';
import { SceneScheduler } from './scheduler.js';
import { TelegramStore } from './telegram/store.js';
import { PostgresTelegramStore } from './telegram/postgres-store.js';
import { HubControl } from './control.js';
import { HubCloudStore } from './cloud/store.js';
import { HubCloud } from './cloud/uplink.js';
import { cloudNotificationTarget, HubCloudNotifications } from './cloud/notifications.js';
import { HubAlarmPublisher } from './cloud/alarm-publisher.js';
import type { SecurityAlarmCapture } from './telegram/alarm-photos.js';
import { HubTelegramMigration } from './cloud/telegram-migration.js';
import {
  acknowledgeLegacyTelegramDeliveries,
  readLegacyTelegramDeliveries,
} from './cloud/telegram-deliveries.js';
import { CloudFirmwareInstaller } from './cloud/firmware.js';
import { CredentialStore, PostgresCredentialStore } from './credentials.js';
import { HubDatabase } from './database.js';
import { ActivityJournal } from './activity-journal.js';
import { currentActivity } from './activity-context.js';
import { MeteoHistoryStore, type MeteoHistoryBackend } from './meteo-history.js';
import { PostgresMeteoHistoryStore } from './meteo-postgres.js';
import { createMeteoHistoryQuery } from './meteo-query.js';
import { ThermostatHistoryStore } from './thermostat-history.js';
import { HeatingHistoryStore } from './heating-history.js';

/** A retired listener must never leave a container running without a working panel. */
async function reopen(backups: HubBackups) {
  try {
    await main(backups);
  } catch (error) {
    console.error('После обслуживания не удалось открыть панель. Требуется перезапуск хаба.');
    setTimeout(() => process.exit(1), 500);
    throw error;
  }
}

async function main(existing?: HubBackups): Promise<void> {
  const config = loadConfig();
  const product = JSON.parse(
    await readFile(new URL('../config/product.json', import.meta.url), 'utf8'),
  ) as Product;
  const webDir = fileURLToPath(new URL('../web/', import.meta.url));
  await stat(`${webDir}/index.html`);
  if (config.mode === 'mqtt' && !config.databaseUrl)
    throw new Error('Задайте подключение к PostgreSQL хаба через FCPLCN_HUB_DATABASE_URL');
  const backups = existing ?? (await new HubBackups(config, product).open());
  const database = config.databaseUrl ? new HubDatabase(config.databaseUrl) : undefined;
  let history: MeteoHistoryBackend | undefined;
  let journal: ActivityJournal | undefined;
  let thermostatHistory: ThermostatHistoryStore | undefined;
  let heatingHistory: HeatingHistoryStore | undefined;
  try {
    const credentials = database
      ? await PostgresCredentialStore.open(database, config.dataDir, config.password)
      : new CredentialStore(config.dataDir, config.password);
    if (backups.maintenance) {
      // Only a local login, static assets and recovery endpoints. Never start the engine,
      // cloud link, alarm deliveries, cameras or timers while ownership is in transit.
      const backup: BackupEndpoint = {
        service: backups,
        offline: async (work) => {
          server.close();
          try {
            return await work();
          } finally {
            await reopen(backups);
          }
        },
      };
      const server = createPanel({
        config,
        product,
        webDir,
        backup,
        sessions: new Sessions(credentials),
      });
      await database?.close();
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, resolve);
      });
      return;
    }
    const telegramStore = database
      ? await PostgresTelegramStore.open(database, config.dataDir)
      : new TelegramStore(config.dataDir);
    if (database) {
      history = await PostgresMeteoHistoryStore.open(database, config.dataDir);
      journal = await ActivityJournal.open(database);
    } else {
      try {
        history = new MeteoHistoryStore(config.dataDir, true);
      } catch {
        console.error('Не удалось открыть демонстрационную историю метеодатчиков.');
      }
    }
    const demo = config.mode === 'demo';
    thermostatHistory = await ThermostatHistoryStore.open(demo ? undefined : database, { demo });
    heatingHistory = await HeatingHistoryStore.open(demo ? undefined : database, { demo });
    await startHub(
      config,
      product,
      webDir,
      backups,
      credentials,
      telegramStore,
      thermostatHistory,
      heatingHistory,
      history,
      database,
      journal,
    );
  } catch (error) {
    try {
      await Promise.all([
        history?.close(),
        journal?.close(),
        thermostatHistory?.close(),
        heatingHistory?.close(),
      ]);
    } finally {
      await database?.close();
    }
    throw error;
  }
}

async function startHub(
  config: HubConfig,
  product: Product,
  webDir: string,
  backups: HubBackups,
  credentials: CredentialStore | PostgresCredentialStore,
  telegramStore: TelegramStore | PostgresTelegramStore,
  thermostatHistory: ThermostatHistoryStore,
  heatingHistory: HeatingHistoryStore,
  history?: MeteoHistoryBackend,
  database?: HubDatabase,
  journal?: ActivityJournal,
): Promise<void> {
  const store = new LabelStore(config.dataDir);
  const allowInsecureLoopback = process.env.FCPLCN_CLOUD_ALLOW_INSECURE_LOOPBACK === '1';
  const cloudStore = new HubCloudStore(config.dataDir, allowInsecureLoopback);
  const migration = new HubTelegramMigration(
    telegramStore,
    cloudStore,
    database &&
      (async (state, send) => {
        const { tokenHash } = state.cursor;
        if (!tokenHash || !state.config.chats.length) return true;
        const chatIds = state.config.chats.map(({ chatId }) => chatId);
        for (let batch = 0; batch < 8; batch++) {
          const deliveries = await readLegacyTelegramDeliveries(database, tokenHash, chatIds);
          if (!deliveries.length) return true;
          await send(deliveries);
          await acknowledgeLegacyTelegramDeliveries(database, tokenHash, deliveries);
        }
        return false;
      }),
  );
  const cloudNotifications =
    database &&
    (await HubCloudNotifications.open(database, cloudStore, undefined, () =>
      migration.canDeliverNotifications(),
    ));
  let captureAlarmPhoto: SecurityAlarmCapture | undefined;
  const alarmPublisher =
    database &&
    (await HubAlarmPublisher.open(
      database,
      config.dataDir,
      () => cloudNotificationTarget(cloudStore.privateConfig()),
      async (...arguments_) => captureAlarmPhoto?.(...arguments_),
    ));
  let labels = store.load();
  const knownPlcIds =
    config.mqttAuthDirectory && config.mqttUsername
      ? await new PlcMqttAccounts({
          mode: 'broker',
          directory: config.mqttAuthDirectory,
          brokerUrl: config.brokerUrl,
          hubUser: config.mqttUsername,
          port: config.mqttPublishedPort || 1883,
        })
          .snapshot()
          .then(({ accounts }) => accounts)
          .catch(() => undefined)
      : undefined;
  let meteoWriteError = false;
  const engine = createEngine(
    engineOptions(config, product, {
      labels,
      knownPlcIds,
      onLabelsChanged: (next) => {
        store.save(next);
        labels = next;
      },
      activity: {
        context: currentActivity,
        ...(journal && {
          commands: journal.commands,
          outages: journal.outages,
          commandStarted: (command) => journal.commandStarted(command),
          commandFinished: (command) => journal.commandFinished(command),
        }),
        outageChanged: (outage) => {
          journal?.outageChanged(outage);
          void alarmPublisher?.notifyConnection(outage).catch(() => {});
        },
      },
      onMeteo: async (id, data, receivedAt) => {
        try {
          await history?.record(id, data, receivedAt);
          meteoWriteError = false;
        } catch {
          if (!meteoWriteError) console.error('Не удалось сохранить показания метеодатчика.');
          meteoWriteError = true;
        }
      },
      onThermostats: (device) => thermostatHistory.observeDevice(device),
      onHeating: (device, alarm) => heatingHistory.observeDevice(device, alarm),
      onLeaks: (...arguments_) => {
        void alarmPublisher?.notifyLeaks(...arguments_).catch(() => {});
      },
      onSecurityAlarm: (...arguments_) => {
        void alarmPublisher?.notifySecurityAlarm(...arguments_).catch(() => {});
      },
      onHeatingAlarm: (...arguments_) => {
        void alarmPublisher?.notifyHeatingAlarm(...arguments_).catch(() => {});
      },
      onPowerAlarm: (...arguments_) => {
        void alarmPublisher?.notifyPowerAlarm(...arguments_).catch(() => {});
      },
    }),
  );
  const readMeteoHistory = history
    ? createMeteoHistoryQuery(
        history,
        (deviceId) => engine.snapshot().devices.find(({ id }) => id === deviceId),
        (deviceId) => labels[deviceId]?.name,
      )
    : undefined;
  let manualBusy = false;
  let scenes: Scenes;
  let scheduler: SceneScheduler;
  try {
    scenes = await Scenes.open(engine, {
      directory: config.dataDir,
      demo: config.mode === 'demo',
      database,
    });
    scheduler = new SceneScheduler(scenes, {
      directory: config.dataDir,
      canRun: () => !manualBusy,
    });
  } catch (error) {
    await engine.stop();
    throw error;
  }
  const observeHistory = () => {
    const snapshot = engine.snapshot();
    thermostatHistory.observe(snapshot);
    heatingHistory.observe(snapshot);
  };
  const controls = new HubControl({
    engine,
    scenes,
    scheduler,
    product,
    mode: config.mode,
    demoLanCameras: config.demoLanCameras,
    dataDir: config.dataDir,
    recordingsDir: backups.recordingsPaused ? null : config.recordingsDir,
    recordingsRequireMarker: config.recordingsRequireMarker,
    meteoHistory: readMeteoHistory,
    thermostatHistory: (deviceId, thermostatId, period) =>
      thermostatHistory.query(deviceId, thermostatId, period),
    heatingHistory: (deviceId, period) => heatingHistory.query(deviceId, period),
    connectionOutages: journal?.readConnectionOutages.bind(journal),
    onBusy: (busy) => {
      manualBusy = busy;
    },
  });
  captureAlarmPhoto = (...arguments_) => controls.cameras.captureSecurityAttachment(...arguments_);
  try {
    await engine.start();
    observeHistory();
  } catch (error) {
    await Promise.all([controls.close(), alarmPublisher?.stop(), engine.stop(), scenes.stop()]);
    throw error;
  }
  if (history instanceof MeteoHistoryStore) {
    try {
      history.seedDemo(engine.snapshot().devices);
    } catch {
      console.error('Не удалось создать демонстрационную историю метеодатчиков.');
    }
  }
  const cloud = new HubCloud(cloudStore, controls, { allowInsecureLoopback });
  const firmware = new CloudFirmwareInstaller({
    control: controls,
    origin: () => cloudStore.publicConfig().url,
    hubId: () => cloudStore.publicConfig().hubId,
    isActive: () => cloud.snapshot().status.state === 'online',
    connection: () => cloud.sessionId(),
    dataDir: config.dataDir,
  });
  controls.setFirmware(firmware);
  const server = createHubServer({
    backup: {
      service: backups,
      offline: async (work) => {
        controls.holdMaintenance();
        backups.pausedForBackup = true;
        try {
          await stop(true);
          return await work();
        } finally {
          backups.pausedForBackup = false;
          await reopen(backups);
        }
      },
    },
    config,
    credentials,
    product,
    engine,
    webDir,
    scenes,
    scheduler,
    control: controls,
    cloud,
    clearDeviceHistory: async (deviceId) => {
      await history?.forgetDevice(deviceId);
      await thermostatHistory.removeDevice(deviceId);
      await heatingHistory.removeDevice(deviceId);
      await journal?.forgetDevice(deviceId);
      await alarmPublisher?.forgetDeviceAlarms(deviceId);
    },
    onManualCommandBusy: (busy) => {
      manualBusy = busy;
    },
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  }).catch(async (error) => {
    await scenes.stop();
    await engine.stop();
    await alarmPublisher?.stop();
    throw error;
  });
  const observationTimer = setInterval(observeHistory, 1_000).unref();
  scheduler.start();
  alarmPublisher?.start();
  cloud.start();
  migration.start();
  cloudNotifications?.start();
  console.log(`${product.name} · ${product.fullName} · Хаб`);
  console.log(
    `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}`,
  );
  console.log(
    config.mode === 'demo'
      ? 'Демонстрация: виртуальные PLC, оборудование не подключается.'
      : 'Локальный MQTT. Автономная логика остаётся на PLC.',
  );
  let stopping = false;
  const stop = async (reloading = false) => {
    if (stopping) return;
    stopping = true;
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    // Close the listening socket while keeping the backup response itself alive.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    clearInterval(observationTimer);
    scheduler.stop();
    const timer = setTimeout(() => process.exit(1), 10_000).unref();
    const camerasClosed = controls.close();
    await firmware.stop();
    await cloudNotifications?.stop();
    await cloud.stop();
    await migration.stop();
    await alarmPublisher?.stop();
    if (!reloading) server.closeAllConnections();
    await Promise.all([
      camerasClosed,
      engine.stop(),
      scenes.stop(),
      reloading ? undefined : closed,
    ]);
    try {
      await Promise.all([
        history?.close(),
        journal?.close(),
        thermostatHistory.close(),
        heatingHistory.close(),
      ]);
    } finally {
      await database?.close();
      clearTimeout(timer);
    }
  };
  const onSignal = () => {
    void stop();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Не удалось запустить хаб');
  process.exitCode = 1;
});
