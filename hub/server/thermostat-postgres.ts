/**
 * @file thermostat-postgres.ts
 * @brief Durable interval and sample storage without interpolation across hub restarts.
 */
import type { HubDatabase } from './database.js';
import { applyHubMigrations } from './migrations.js';
import type {
  HistoryBatch,
  HistoryRecords,
  Series,
  ThermostatArchive,
} from './thermostat-history.js';

const upsertSeries = `
  INSERT INTO hub_thermostat_series (device_id, thermostat_id, device_name, thermostat_name, seen_ms)
  SELECT "deviceId", "thermostatId", "deviceName", "thermostatName", "seenMs"
  FROM jsonb_to_recordset($1::jsonb) AS input (
    "deviceId" text, "thermostatId" text, "deviceName" text, "thermostatName" text, "seenMs" bigint
  )
  ON CONFLICT (device_id, thermostat_id) DO UPDATE SET
    device_name = excluded.device_name, thermostat_name = excluded.thermostat_name,
    seen_ms = greatest(hub_thermostat_series.seen_ms, excluded.seen_ms)
`;

const upsertSpans = `
  INSERT INTO hub_thermostat_intervals (
    device_id, thermostat_id, start_ms, end_ms, setpoint_c, relay_on, temperature_available
  )
  SELECT "deviceId", "thermostatId", "startMs", "endMs", "setpointC", "relayOn", "temperatureAvailable"
  FROM jsonb_to_recordset($1::jsonb) AS input (
    "deviceId" text, "thermostatId" text, "startMs" bigint, "endMs" bigint,
    "setpointC" double precision, "relayOn" boolean, "temperatureAvailable" boolean
  )
  ON CONFLICT (device_id, thermostat_id, start_ms) DO UPDATE SET
    end_ms = greatest(hub_thermostat_intervals.end_ms, excluded.end_ms),
    setpoint_c = excluded.setpoint_c, relay_on = excluded.relay_on,
    temperature_available = excluded.temperature_available
`;

const upsertSamples = `
  INSERT INTO hub_thermostat_points (device_id, thermostat_id, at_ms, temperature_c)
  SELECT "deviceId", "thermostatId", "atMs", "temperatureC"
  FROM jsonb_to_recordset($1::jsonb) AS input (
    "deviceId" text, "thermostatId" text, "atMs" bigint, "temperatureC" double precision
  )
  ON CONFLICT (device_id, thermostat_id, at_ms) DO UPDATE SET temperature_c = excluded.temperature_c
`;

/** @brief Persist thermostat measurements and state intervals in PostgreSQL. */
export class PostgresThermostatArchive implements ThermostatArchive {
  /** @brief Use the hub database for thermostat samples and operating intervals. */
  private constructor(private readonly database: HubDatabase) {}

  /** @brief Prepare the persistent thermostat history tables. */
  static async open(database: HubDatabase) {
    await database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(884062)');
      await applyHubMigrations(sql, 'thermostatHistory');
    });
    return new PostgresThermostatArchive(database);
  }

  /** @brief Write a batch of temperatures and relay intervals. */
  write(batch: HistoryBatch) {
    return this.database.transaction(async (sql) => {
      if (batch.series.length) await sql.query(upsertSeries, [JSON.stringify(batch.series)]);
      if (batch.spans.length) await sql.query(upsertSpans, [JSON.stringify(batch.spans)]);
      if (batch.samples.length) await sql.query(upsertSamples, [JSON.stringify(batch.samples)]);
    });
  }

  /** @brief Load samples and intervals intersecting the selected period. */
  async read(address: Pick<Series, 'deviceId' | 'thermostatId'>, from: number, to: number) {
    const identity = [address.deviceId, address.thermostatId];
    const [[series], spans, samples] = await this.database.transaction(async (sql) => {
      await sql.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows } = await sql.query<Series>(
        `SELECT device_id AS "deviceId",
        thermostat_id AS "thermostatId", device_name AS "deviceName",
        thermostat_name AS "thermostatName", seen_ms::double precision AS "seenMs" FROM hub_thermostat_series
        WHERE device_id = $1 AND thermostat_id = $2`,
        identity,
      );
      const spans = await sql.query<HistoryRecords['spans'][number]>(
        `SELECT
        device_id AS "deviceId", thermostat_id AS "thermostatId",
        start_ms::double precision AS "startMs", end_ms::double precision AS "endMs",
        setpoint_c AS "setpointC", relay_on AS "relayOn", temperature_available AS "temperatureAvailable"
        FROM hub_thermostat_intervals
        WHERE device_id = $1 AND thermostat_id = $2 AND end_ms >= $3 AND start_ms <= $4`,
        [...identity, from, to],
      );
      const samples = await sql.query<HistoryRecords['samples'][number]>(
        `SELECT
        device_id AS "deviceId", thermostat_id AS "thermostatId",
        at_ms::double precision AS "atMs", temperature_c AS "temperatureC" FROM hub_thermostat_points
        WHERE device_id = $1 AND thermostat_id = $2 AND at_ms >= $3 AND at_ms <= $4`,
        [...identity, from, to],
      );
      return [rows, spans.rows, samples.rows] as const;
    });
    return { series, spans, samples };
  }

  /** @brief Remove expired thermostat records. */
  prune(cutoff: number) {
    return this.database.transaction(async (sql) => {
      await sql.query('DELETE FROM hub_thermostat_intervals WHERE end_ms < $1', [cutoff]);
      await sql.query('DELETE FROM hub_thermostat_points WHERE at_ms < $1', [cutoff]);
      await sql.query(
        `DELETE FROM hub_thermostat_series AS series WHERE seen_ms < $1
        AND NOT EXISTS (SELECT 1 FROM hub_thermostat_intervals AS span
          WHERE span.device_id = series.device_id AND span.thermostat_id = series.thermostat_id)`,
        [cutoff],
      );
    });
  }

  /** @brief Delete archived thermostat observations for one device. */
  removeDevice(deviceId: string) {
    return this.database.transaction(async (sql) => {
      await sql.query('DELETE FROM hub_thermostat_intervals WHERE device_id = $1', [deviceId]);
      await sql.query('DELETE FROM hub_thermostat_points WHERE device_id = $1', [deviceId]);
      await sql.query('DELETE FROM hub_thermostat_series WHERE device_id = $1', [deviceId]);
    });
  }
}
