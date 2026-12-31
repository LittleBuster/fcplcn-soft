/**
 * @file main.ts
 * @brief FCPLCn own-VPS entry point: PostgreSQL identities and a private hub MQTT uplink.
 */
import { log, startLogging, stopLogging } from '../../hub/shared/node/service-log.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Product } from '../../hub/shared/types.js';
import { CloudBridge } from './bridge.js';
import { BrokerAdmin } from './broker.js';
import { CloudDatabase } from './db.js';
import { loadCloudConfig } from './config.js';
import { createCloudServer } from './http.js';
import { CloudArtifacts } from './artifacts.js';
import { createCloudAccounts } from './application/accounts.js';
import { CloudHubRepository } from './storage/hubs.js';

/** @brief Initialize cloud services and coordinate orderly shutdown. */
async function main(): Promise<void> {
  const config = loadCloudConfig();
  startLogging(config.dataDir);
  log.info('CLOUD', 'Запуск облачного сервиса');
  const product = JSON.parse(
    await readFile(new URL('../../config/product.json', import.meta.url), 'utf8'),
  ) as Product;
  const db = new CloudDatabase(config.databaseUrl);
  const accounts = createCloudAccounts(db, config);
  try {
    await db.migrate();
    await accounts.initialize();
    await accounts.auditResults.flush();
    // Single cloud instance: an unfinished pre-dispatch intent must never be replayed on restart.
    await accounts.homes.recoverPendingAudit();
  } catch (error) {
    await db.close();
    throw error;
  }
  const common = {
    brokerUrl: config.brokerUrl,
    username: config.mqttUsername,
    password: config.mqttPassword,
    ca: config.mqttCa,
    allowInsecureLoopback: config.allowInsecureLoopback,
  };
  const broker = new BrokerAdmin({
    ...common,
    publicBrokerUrl: config.publicBrokerUrl,
    publicCa: config.publicMqttCa,
  });
  const hubRepository = new CloudHubRepository(db);
  const bridge = new CloudBridge({
    ...common,
    authorizeHub: (id) => hubRepository.authorized(id),
    onSnapshot: (id, view) => hubRepository.saveSnapshot(id, view),
  });
  const results = await Promise.allSettled([broker.start(), bridge.start()]);
  if (results.some((result) => result.status === 'rejected'))
    log.error(
      'MQTT',
      'FCPLCn: облачный MQTT пока недоступен; локальный интерфейс пользователей остаётся доступным.',
    );
  const server = createCloudServer({
    config,
    db,
    product,
    bridge,
    broker,
    mqttReady: () => broker.isReady && bridge.isReady,
    hubRepository,
    accounts,
    artifacts: new CloudArtifacts(config.dataDir, product.name),
    webDir: fileURLToPath(new URL('../../web/', import.meta.url)),
    portalDir: fileURLToPath(new URL('../../portal/', import.meta.url)),
    plcDir: fileURLToPath(new URL('../../plc/', import.meta.url)),
  });
  await (async () => {
    await server.ready;
    // This deployment runs one cloud instance, so any reservations left on boot were interrupted.
    await server.pairing.reconcilePending({ recoverProvisioning: true });
    await server.telegram.start();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  })().catch(async (error) => {
    await Promise.all([server.telegram.stop(), bridge.stop(), broker.stop()]);
    await db.close();
    throw error;
  });
  log.info('CLOUD', `${product.name} · ${product.fullName} · Облако`);
  log.info('CLOUD', config.publicOrigin);
  const brokerReconciliation = setInterval(() => {
    void server.pairing.reconcilePending().catch(() => {});
  }, 15000).unref();
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info('CLOUD', 'Остановка облачного сервиса');
    clearInterval(brokerReconciliation);
    const deadline = setTimeout(() => process.exit(1), 12000).unref();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.telegram.stop();
    await Promise.all([bridge.stop(), broker.stop()]);
    await db.close();
    await stopLogging();
    clearTimeout(deadline);
  };
  process.once('SIGTERM', () => {
    void stop();
  });
  process.once('SIGINT', () => {
    void stop();
  });
}
void main().catch(async () => {
  log.error(
    'CLOUD',
    'FCPLCn: не удалось запустить облачный сервис. Проверьте настройки и доступность PostgreSQL.',
  );
  await stopLogging();
  process.exitCode = 1;
});
