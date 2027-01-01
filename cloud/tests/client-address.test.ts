/**
 * @file client-address.test.ts
 * @brief Client IP selection with trusted local proxies and direct connections.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { clientAddress } from '../server/http.js';

test('the per-client limiter key uses only a valid address from the configured proxy', async () => {
  const proxy = '127.0.0.1';
  assert.equal(await clientAddress('::ffff:127.0.0.1', '192.0.2.1', proxy), '192.0.2.1');
  assert.equal(await clientAddress(proxy, '2001:0db8:0:0:0:0:0:2', proxy), '2001:db8::2');
  assert.equal(await clientAddress(proxy, '192.0.2.1'), proxy);
  assert.equal(await clientAddress('192.0.2.20', '192.0.2.1', proxy), '192.0.2.20');
  assert.equal(await clientAddress(proxy, '192.0.2.1, 192.0.2.2', proxy), proxy);
  assert.equal(await clientAddress(proxy, ['192.0.2.1', '192.0.2.2'], proxy), proxy);
});
