/** @file The hub's legacy credentials and pending alerts leave only through the paired migration. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  HubTelegramMigration,
  type LegacyTelegramSource,
} from '../server/cloud/telegram-migration.js';
import type { CloudSettings } from '../server/cloud/store.js';
import { defaultTelegramState } from '../server/telegram/store.js';

const token = '321654987:' + 'A'.repeat(35);
const config: CloudSettings = {
  version: 1,
  revision: 1,
  installationId: 'test_installation_id',
  enabled: true,
  url: 'https://cloud.example.test',
  name: 'Дом',
  claim: {
    protocolVersion: 1,
    homeId: 'fc35a031-96a1-4f94-a5d4-cfb4a8874dfc',
    hubId: 'b6f3a5b8-f24b-4be7-9be5-0f25434525dc',
    broker: { username: 'test', password: 'a'.repeat(32), brokerUrl: 'mqtts://cloud.example.test' },
  },
};

/** @brief Build a pre-migration configuration to verify backward compatibility. */
function legacy() {
  const state = defaultTelegramState();
  state.config.token = token;
  state.config.enabled = true;
  state.cursor.tokenHash = createHash('sha256').update(token).digest('hex');
  return state;
}

test(
  'Telegram migration waits for configuration and pending-delivery acknowledgements before clearing the hub',
  { timeout: 3000 },
  async (t) => {
    const state = legacy();
    let finished!: () => void;
    const end = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const paths: string[] = [];
    const { claim, installationId, url } = config;
    const source: LegacyTelegramSource = {
      cloudTransferState: () => (endState ? undefined : state),
      finishCloudTransfer(value) {
        assert.deepEqual(value, state);
        assert.deepEqual(paths, [
          '/api/v1/hubs/telegram/import',
          '/api/v1/hubs/telegram/import-deliveries',
        ]);
        endState = true;
        finished();
      },
    };
    let endState = false;
    const migration = new HubTelegramMigration(
      source,
      { privateConfig: () => config },
      async (value, send) => {
        assert.deepEqual(value, state);
        assert.equal(migration.canDeliverNotifications(), false);
        await send([{ eventId: 'event' }]);
        return true;
      },
      async (target, options) => {
        const location = new URL(String(target));
        assert.equal(location.origin, url);
        assert.equal(options?.redirect, 'error');
        assert.equal(
          new Headers(options?.headers).get('authorization'),
          'Bearer ' + claim!.broker.password,
        );
        const payload = JSON.parse(String(options?.body));
        assert.equal(payload.hubId, claim!.hubId);
        assert.equal(payload.installationId, installationId);
        paths.push(location.pathname);
        if (location.pathname.endsWith('/import-deliveries')) {
          assert.equal(payload.tokenHash, state.cursor.tokenHash);
          assert.equal(Object.hasOwn(payload, 'state'), false);
          return Response.json({ ok: true });
        }
        assert.deepEqual(payload.state, state);
        return Response.json({ ok: true, status: 'imported' });
      },
    );
    t.after(() => migration.stop());
    migration.start();
    await end;
    assert.equal(migration.canDeliverNotifications(), true);
  },
);

test('a conflict preserves local private settings and releases the alarm outbox', async () => {
  const state = legacy();
  const migration = new HubTelegramMigration(
    {
      cloudTransferState: () => state,
      finishCloudTransfer: () => assert.fail('Conflicting configuration was cleared'),
    },
    { privateConfig: () => config },
    undefined,
    async () => Response.json({ ok: true, status: 'existing' }),
  );
  migration.start();
  await migration.stop();
  assert.equal(migration.canDeliverNotifications(), true);
  assert.equal(state.config.token, token);
});
