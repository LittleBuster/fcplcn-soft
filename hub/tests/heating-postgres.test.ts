/**
 * @file heating-postgres.test.ts
 * @brief Persistence and retention of heating events across database connections.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { HubDatabase } from '../server/database.js';
import type { HeatingHistoryBatch } from '../server/heating-history.js';
import { PostgresHeatingArchive } from '../server/heating-postgres.js';

const url = process.env.FCPLCN_HUB_TEST_DATABASE_URL;

test(
  'PostgreSQL preserves exact heating history, retries, retention and device removal',
  {
    skip: !url,
  },
  async () => {
    if (!url) return;
    const schema = 'heating_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(url);
    let database: HubDatabase | undefined;
    const now = Date.parse('2026-12-06T12:00:00Z');
    const cutoff = now - 7 * 24 * 60 * 60 * 1000;
    const deviceId = 'fcplcn-boiler';
    const expiredId = 'fcplcn-old-boiler';
    const neighborId = 'fcplcn-annex';
    const circuits = [
      { id: 'kitchen', name: 'Кухня' },
      { id: 'bathroom', name: 'Ванная' },
    ];
    const series = { deviceId, deviceName: 'Котельная', seenMs: now, circuits };
    const spans = [
      {
        deviceId,
        startMs: cutoff - 10_000,
        endMs: cutoff - 1000,
        boilerOn: false,
        pumpOn: false,
        alarmOn: null,
        temperatureKeys: [],
      },
      {
        deviceId,
        startMs: cutoff - 1000,
        endMs: cutoff + 2000,
        boilerOn: true,
        pumpOn: false,
        alarmOn: false,
        temperatureKeys: ['boilerSupplyC'],
      },
      {
        deviceId,
        startMs: cutoff + 2000,
        endMs: cutoff + 4000,
        boilerOn: true,
        pumpOn: true,
        alarmOn: false,
        temperatureKeys: ['boilerSupplyC', 'floor:kitchen', 'pumpSupplyC'],
      },
      {
        deviceId,
        startMs: cutoff + 10_000,
        endMs: cutoff + 11_000,
        boilerOn: false,
        pumpOn: null,
        alarmOn: true,
        temperatureKeys: [],
      },
    ];
    const points = [
      {
        deviceId,
        atMs: cutoff - 8000,
        boilerSupplyC: 53.1,
        boilerReturnC: 41.2,
        pumpSupplyC: null,
        pumpReturnC: null,
        floor: [],
      },
      {
        deviceId,
        atMs: cutoff + 3000,
        boilerSupplyC: 54.3,
        boilerReturnC: null,
        pumpSupplyC: 37.2,
        pumpReturnC: 30.1,
        floor: [
          { ...circuits[0], temperatureC: 27.1 },
          { ...circuits[1], temperatureC: null },
        ],
      },
    ];
    const batch: HeatingHistoryBatch = {
      series: [
        series,
        { ...series, deviceId: expiredId, seenMs: cutoff - 8000 },
        { ...series, deviceId: neighborId },
      ],
      spans: [...spans, { ...spans[0], deviceId: expiredId }],
      samples: [
        ...points,
        { ...points[0], deviceId: expiredId },
        { ...points[1], deviceId: neighborId },
      ],
    };
    const empty = { series: undefined, spans: [], samples: [] };
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      database = new HubDatabase(url, { schema });
      let archive = await PostgresHeatingArchive.open(database);
      await Promise.all([archive.write(batch), archive.write(batch)]);
      await archive.write({
        series: [{ ...series, deviceName: 'Старое название', seenMs: cutoff }],
        spans: [{ ...spans[2], endMs: spans[2].endMs - 1000, pumpOn: false }],
        samples: [],
      });

      await assert.rejects(
        archive.write({
          series: [{ ...series, deviceName: 'Неподтверждённое название', seenMs: now + 1000 }],
          spans: [{ ...spans[3], startMs: now, endMs: now + 1000 }],
          samples: [{ ...points[1], atMs: 0.5 }],
        }),
      );

      await database.close();
      database = new HubDatabase(url, { schema });
      archive = await PostgresHeatingArchive.open(database);
      assert.deepEqual(await archive.read(deviceId, cutoff - 10_000, now + 2000), {
        series,
        spans,
        samples: points,
      });
      assert.deepEqual(await archive.read(deviceId, cutoff + 2500, cutoff + 3500), {
        series,
        spans: [spans[2]],
        samples: [points[1]],
      });

      await archive.prune(cutoff);
      assert.deepEqual(await archive.read(deviceId, cutoff - 10_000, now), {
        series,
        spans: spans.slice(1),
        samples: points.slice(1),
      });
      assert.deepEqual(await archive.read(expiredId, cutoff - 10_000, now), empty);
      await archive.removeDevice(deviceId);
      assert.deepEqual(await archive.read(deviceId, cutoff - 10_000, now), empty);
      assert.deepEqual(await archive.read(neighborId, cutoff, now), {
        series: { ...series, deviceId: neighborId },
        spans: [],
        samples: [{ ...points[1], deviceId: neighborId }],
      });
    } finally {
      await database?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
    }
  },
);
