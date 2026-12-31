/**
 * @file hub-links.test.ts
 * @brief Regression coverage for transient MQTT gaps and asymmetric cloud link notifications.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { hubLinkEvidence, type HubLinkTiming } from '../server/hub-links.js';

test('a disconnect preserves the last frame for 45 seconds, independently for each hub', () => {
  const links = new Map<string, HubLinkTiming>([
    ['one', { at: 0, onlineSince: null }],
    ['two', { at: 30_000, onlineSince: 10_000 }],
  ]);
  const offline = () => false;
  assert.deepEqual(hubLinkEvidence(links, 44_999, offline), { recent: ['one', 'two'], stable: [] });
  assert.deepEqual(hubLinkEvidence(links, 45_000, offline), { recent: ['two'], stable: [] });
  assert.deepEqual(hubLinkEvidence(links, 75_000, offline), { recent: [], stable: [] });
});

test('recovery requires fresh frames spanning 10 seconds within one uninterrupted session', () => {
  const links = new Map<string, HubLinkTiming>([
    ['single', { at: 0, onlineSince: 0 }],
    ['brief', { at: 9_999, onlineSince: 0 }],
    ['invalidated', { at: 12_000, onlineSince: null }],
    ['stale', { at: 11_000, onlineSince: 0 }],
    ['reconnected', { at: 12_000, onlineSince: 11_000 }],
    ['stable', { at: 10_000, onlineSince: 0 }],
  ]);
  const evidence = hubLinkEvidence(links, 13_000, (id) => id !== 'stale');
  assert.deepEqual(evidence.recent, [...links.keys()]);
  assert.deepEqual(evidence.stable, ['stable']);
});
