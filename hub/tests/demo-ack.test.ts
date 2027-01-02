/** @file Keep delayed virtual controller acknowledgements scoped to the boot that received the command. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDemo } from '../src/protocol/demo.js';
import { DemoPLC, demoRoms } from '../src/protocol/demo-plc.js';
import { demoPresets } from '../src/protocol/demo-presets.js';
import { HubRegistry } from '../src/protocol/registry.js';

test('a reboot retires both queued commands and replies before sequence reuse', async (t) => {
  const product = { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' };
  const registry = new HubRegistry(
    {
      product,
      mode: 'demo',
      brokerUrl: 'mqtt://localhost',
      clientId: 'demo-ack-test',
      staleAfterMs: 35_000,
      commandTimeoutMs: 5000,
      labels: {},
      onLabelsChanged() {},
    },
    { async publish() {} },
  );
  const [preset] = demoPresets(product, demoRoms);
  const uptime = t.mock.method(DemoPLC.prototype, 'uptimeMs');
  const demo = createDemo(registry, product, { presets: [preset] });
  t.after(() => demo.stop());
  const device = uptime.mock.calls[0].this as DemoPLC;
  const command = t.mock.method(device, 'command', async () => ({ status: 200, data: {} }));
  const receive = t.mock.method(registry, 'receive');
  const topic = `fcplcn/${preset.id}/controllers/lights`;
  const replies = () =>
    receive.mock.calls.filter(({ arguments: args }) => args[0] === topic + '/ack');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const send = () =>
    demo.command(
      topic + '/set',
      JSON.stringify({
        bootId: device.bootId,
        sequence: 1,
        id: 'light-1',
        value: true,
        expiresAtUptimeMs: device.uptimeMs() + 5000,
      }),
    );

  send();
  device.bootId = 'boot-before-dispatch';
  t.mock.timers.tick(100);
  await setImmediate();
  assert.equal(replies().length, 0);
  assert.equal(command.mock.callCount(), 0);
  assert.equal(device.sequences.lights, 0);

  send();
  t.mock.timers.tick(100);
  assert.equal(command.mock.callCount(), 1);
  device.bootId = 'boot-before-reply';
  await setImmediate();
  assert.equal(replies().length, 0);
  assert.equal(device.sequences.lights, 0);

  send();
  t.mock.timers.tick(100);
  await setImmediate();
  assert.equal(command.mock.callCount(), 2);
  assert.equal(replies().length, 1);
  assert.equal(device.sequences.lights, 1);
  const reply = JSON.parse(String(replies()[0].arguments[1]));
  assert.equal(reply.bootId, device.bootId);
  assert.equal(reply.ok, true);
});
