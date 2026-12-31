/**
 * @file heating-postgres.ts
 * @brief Durable heating observations and relay intervals across hub restarts.
 */
import type { HubDatabase } from './database.js';
import type {
  HeatingArchive,
  HeatingHistoryBatch,
  HeatingHistoryRecords,
  HeatingSeries,
} from './heating-history.js';
import { applyHubMigrations } from './migrations.js';

const archiveLock = 'SELECT pg_advisory_xact_lock(884063)';

const upsertSeries = `
  INSERT INTO hub_heating_series (device_id, device_name, seen_ms, circuits)
  SELECT "deviceId", "deviceName", "seenMs", circuits
  FROM jsonb_to_recordset($1::jsonb) AS input (
    "deviceId" text, "deviceName" text, "seenMs" bigint, circuits jsonb
  )
  ON CONFLICT (device_id) DO UPDATE SET
    device_name = excluded.device_name, seen_ms = excluded.seen_ms, circuits = excluded.circuits
  WHERE excluded.seen_ms >= hub_heating_series.seen_ms
`;

const upsertSpans = `
  INSERT INTO hub_heating_intervals (
    device_id, start_ms, end_ms, boiler_on, pump_on, alarm_on, temperature_keys
  )
  SELECT "deviceId", "startMs", "endMs", "boilerOn", "pumpOn", "alarmOn", "temperatureKeys"
  FROM jsonb_to_recordset($1::jsonb) AS input (
    "deviceId" text, "startMs" bigint, "endMs" bigint, "boilerOn" boolean,
    "pumpOn" boolean, "alarmOn" boolean, "temperatureKeys" text[]
  )
  ON CONFLICT (device_id, start_ms) DO UPDATE SET
    end_ms = excluded.end_ms, boiler_on = excluded.boiler_on, pump_on = excluded.pump_on,
    alarm_on = excluded.alarm_on, temperature_keys = excluded.temperature_keys
  WHERE excluded.end_ms >= hub_heating_intervals.end_ms
`;

const upsertSamples = `
  INSERT INTO hub_heating_points (
    device_id, at_ms, boiler_supply_c, boiler_return_c, pump_supply_c, pump_return_c, floor
  )
  SELECT "deviceId", "atMs", "boilerSupplyC", "boilerReturnC", "pumpSupplyC", "pumpReturnC", floor
  FROM jsonb_to_recordset($1::jsonb) AS input (
    "deviceId" text, "atMs" bigint, "boilerSupplyC" double precision,
    "boilerReturnC" double precision, "pumpSupplyC" double precision,
    "pumpReturnC" double precision, floor jsonb
  )
  ON CONFLICT (device_id, at_ms) DO UPDATE SET
    boiler_supply_c = excluded.boiler_supply_c, boiler_return_c = excluded.boiler_return_c,
    pump_supply_c = excluded.pump_supply_c, pump_return_c = excluded.pump_return_c, floor = excluded.floor
`;

/** @brief Persist heating samples and relay intervals in PostgreSQL. */
export class PostgresHeatingArchive implements HeatingArchive {
  /** @brief Use the hub database for heating observations and relay intervals. */
  private constructor(private readonly database: HubDatabase) {}

  /** @brief Prepare heating history tables and retention. */
  static async open(database: HubDatabase) {
    await database.transaction(async (sql) => {
      await sql.query(archiveLock);
      await applyHubMigrations(sql, 'heatingHistory');
    });
    return new PostgresHeatingArchive(database);
  }

  /** @brief Persist a batch of heating samples and intervals. */
  write(batch: HeatingHistoryBatch) {
    return this.database.transaction(async (sql) => {
      await sql.query(archiveLock);
      if (batch.series.length) await sql.query(upsertSeries, [JSON.stringify(batch.series)]);
      if (batch.spans.length) await sql.query(upsertSpans, [JSON.stringify(batch.spans)]);
      if (batch.samples.length) await sql.query(upsertSamples, [JSON.stringify(batch.samples)]);
    });
  }

  /** @brief Load heating observations intersecting the requested window. */
  async read(deviceId: string, from: number, to: number): Promise<HeatingHistoryRecords> {
    return this.database.transaction(async (sql) => {
      await sql.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {
        rows: [series],
      } = await sql.query<HeatingSeries>(
        `SELECT device_id AS "deviceId", device_name AS "deviceName",
          seen_ms::double precision AS "seenMs", circuits
        FROM hub_heating_series WHERE device_id = $1`,
        [deviceId],
      );
      const { rows: spans } = await sql.query<HeatingHistoryRecords['spans'][number]>(
        `SELECT device_id AS "deviceId", start_ms::double precision AS "startMs",
          end_ms::double precision AS "endMs", boiler_on AS "boilerOn", pump_on AS "pumpOn",
          alarm_on AS "alarmOn", temperature_keys AS "temperatureKeys"
        FROM hub_heating_intervals
        WHERE device_id = $1 AND end_ms >= $2 AND start_ms <= $3
        ORDER BY start_ms`,
        [deviceId, from, to],
      );
      const { rows: samples } = await sql.query<HeatingHistoryRecords['samples'][number]>(
        `SELECT device_id AS "deviceId", at_ms::double precision AS "atMs",
          boiler_supply_c AS "boilerSupplyC", boiler_return_c AS "boilerReturnC",
          pump_supply_c AS "pumpSupplyC", pump_return_c AS "pumpReturnC", floor
        FROM hub_heating_points
        WHERE device_id = $1 AND at_ms >= $2 AND at_ms <= $3
        ORDER BY at_ms`,
        [deviceId, from, to],
      );
      return { series, spans, samples };
    });
  }

  /** @brief Remove expired heating history. */
  prune(cutoff: number) {
    return this.database.transaction(async (sql) => {
      await sql.query(archiveLock);
      await sql.query('DELETE FROM hub_heating_intervals WHERE end_ms < $1', [cutoff]);
      await sql.query('DELETE FROM hub_heating_points WHERE at_ms < $1', [cutoff]);
      await sql.query(
        `DELETE FROM hub_heating_series AS series
        WHERE seen_ms < $1
          AND NOT EXISTS (SELECT 1 FROM hub_heating_intervals WHERE device_id = series.device_id)
          AND NOT EXISTS (SELECT 1 FROM hub_heating_points WHERE device_id = series.device_id)`,
        [cutoff],
      );
    });
  }

  /** @brief Delete the heating archive of a forgotten device. */
  removeDevice(deviceId: string) {
    return this.database.transaction(async (sql) => {
      await sql.query(archiveLock);
      await sql.query('DELETE FROM hub_heating_intervals WHERE device_id = $1', [deviceId]);
      await sql.query('DELETE FROM hub_heating_points WHERE device_id = $1', [deviceId]);
      await sql.query('DELETE FROM hub_heating_series WHERE device_id = $1', [deviceId]);
    });
  }
}
