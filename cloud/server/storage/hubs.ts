import { CLOUD_MAX_PACKET, type CloudHubView } from '../../../hub/shared/cloud.js';
import { cloudAccessLock, type CloudDatabase, type SQL } from '../db.js';
import { CloudError, uuid } from '../errors.js';
import { recentSnapshot } from './history.js';

interface PairCode {
  home_id: string;
  created_by: string;
}

interface HubRecord {
  id: string;
  home_id: string;
  name: string;
  revoked_at: Date | null;
  last_seen_at: Date | null;
}

/** PostgreSQL owns the hub's admission, pairing reservation and public snapshot. */
export class CloudHubRepository {
  constructor(private readonly db: CloudDatabase) {}

  async lockHome(sql: SQL, homeId: string): Promise<void> {
    if (!uuid(homeId)) throw new CloudError('Дом не найден', 404);
    await sql.query('SELECT id FROM cloud_homes WHERE id=$1 FOR UPDATE', [homeId]);
  }

  async createCode(sql: SQL, hash: string, homeId: string, actor: string): Promise<Date> {
    const { rows } = await sql.query<{ expires_at: Date }>(
      "INSERT INTO cloud_pair_codes(code_hash,home_id,created_by,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes') RETURNING expires_at",
      [hash, homeId, actor],
    );
    return rows[0].expires_at;
  }

  private async validPairCode(sql: SQL, hash: string): Promise<PairCode> {
    const { rows } = await sql.query<PairCode>(
      'SELECT home_id,created_by FROM cloud_pair_codes WHERE code_hash=$1 AND used_at IS NULL AND expires_at>clock_timestamp()',
      [hash],
    );
    if (!rows[0]) throw new CloudError('Код привязки неверен, использован или истёк', 404);
    return rows[0];
  }

  // Home membership changes and pair-code consumption serialize on the same home row.
  async lockValidPairCode(sql: SQL, hash: string, homeId?: string): Promise<PairCode> {
    await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
    await this.lockHome(sql, homeId ?? (await this.validPairCode(sql, hash)).home_id);
    const pair = await this.validPairCode(sql, hash);
    const administrator = await sql.query(
      `SELECT 1 FROM cloud_members m JOIN cloud_users u ON u.id=m.user_id
        WHERE m.home_id=$1 AND m.user_id=$2 AND u.is_admin`,
      [pair.home_id, pair.created_by],
    );
    if (!administrator.rowCount || (homeId && pair.home_id !== homeId))
      throw new CloudError('Код привязки отозван', 404);
    return pair;
  }

  async reserve(
    sql: SQL,
    hub: {
      id: string;
      homeId: string;
      name: string;
      installationId: string;
      publicKey: string | null;
      claimCodeHash: string | null;
    },
  ): Promise<void> {
    const result = await sql.query(
      "INSERT INTO cloud_hubs(id,home_id,name,installation_id,public_key,claim_code_hash,broker_state) VALUES($1,$2,$3,$4,$5,$6,'provisioning') ON CONFLICT DO NOTHING RETURNING id",
      [hub.id, hub.homeId, hub.name, hub.installationId, hub.publicKey, hub.claimCodeHash],
    );
    if (!result.rowCount)
      throw new CloudError(
        'Дом или этот хаб уже привязан. Сначала отзовите прежнее подключение.',
        409,
      );
  }

  async activate(sql: SQL, hubId: string, codeHash: string, secretHash: string): Promise<void> {
    const result = await sql.query(
      "UPDATE cloud_hubs SET broker_state='active',broker_secret_hash=$2 WHERE id=$1 AND broker_state='provisioning' RETURNING id",
      [hubId, secretHash],
    );
    if (!result.rowCount) throw new CloudError('Привязка хаба отменена', 409);
    await sql.query('UPDATE cloud_pair_codes SET used_at=now() WHERE code_hash=$1', [codeHash]);
  }

  async activationCommitted(id: string, secretHash: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      "SELECT 1 FROM cloud_hubs WHERE id=$1 AND broker_secret_hash=$2 AND broker_state='active' AND revoked_at IS NULL",
      [id, secretHash],
    );
    return Boolean(rowCount);
  }

  async recoverableClaim(installationId: string, codeHash: string) {
    const { rows } = await this.db.query<{
      id: string;
      home_id: string;
      broker_secret_hash: string;
    }>(
      "SELECT id,home_id,broker_secret_hash FROM cloud_hubs WHERE installation_id=$1 AND claim_code_hash=$2 AND broker_state='active' AND revoked_at IS NULL AND broker_secret_hash IS NOT NULL",
      [installationId, codeHash],
    );
    return rows[0];
  }

  async hubForDisconnect(sql: SQL, id: string, installationId: string) {
    return (
      await sql.query<{ broker_secret_hash: string | null; home_id: string }>(
        'SELECT broker_secret_hash,home_id FROM cloud_hubs WHERE id=$1 AND installation_id=$2 FOR UPDATE',
        [id, installationId],
      )
    ).rows[0];
  }

  async homeHubExists(sql: SQL, id: string, homeId: string): Promise<boolean> {
    const result = await sql.query(
      'SELECT 1 FROM cloud_hubs WHERE id=$1 AND home_id=$2 FOR UPDATE',
      [id, homeId],
    );
    return Boolean(result.rowCount);
  }

  async retire(sql: SQL, id: string): Promise<boolean> {
    const result = await sql.query(
      "UPDATE cloud_hubs SET broker_state='revoking',revoked_at=now(),snapshot=NULL,snapshot_at=NULL WHERE id=$1 AND broker_state IN ('active','provisioning') RETURNING id",
      [id],
    );
    return Boolean(result.rowCount);
  }

  async abandonReservation(id: string): Promise<void> {
    await this.db.query(
      "UPDATE cloud_hubs SET broker_state='revoking',revoked_at=now() WHERE id=$1 AND broker_state='provisioning'",
      [id],
    );
  }

  async retireAbandonedReservations(live: string[], startup: boolean): Promise<void> {
    await this.db.query(
      "UPDATE cloud_hubs SET broker_state='revoking',revoked_at=now() WHERE broker_state='provisioning' AND id<>ALL($1::uuid[]) AND ($2 OR created_at<now()-interval '1 minute')",
      [live, startup],
    );
  }

  async cleanupCandidates(): Promise<string[]> {
    const { rows } = await this.db.query<{ id: string }>(
      "SELECT id FROM cloud_hubs WHERE broker_state='revoking' ORDER BY broker_cleanup_attempt_at NULLS FIRST,revoked_at LIMIT 16",
    );
    return rows.map((row) => row.id);
  }

  async beginCleanup(id: string): Promise<boolean> {
    const result = await this.db.query(
      "UPDATE cloud_hubs SET broker_cleanup_attempt_at=now() WHERE id=$1 AND broker_state='revoking' RETURNING id",
      [id],
    );
    return Boolean(result.rowCount);
  }

  async finishCleanup(id: string): Promise<void> {
    await this.db.query(
      "UPDATE cloud_hubs SET broker_state='revoked' WHERE id=$1 AND broker_state='revoking'",
      [id],
    );
  }

  async authorized(id: string): Promise<boolean> {
    if (!uuid(id)) return false;
    const result = await this.db.query(
      "SELECT 1 FROM cloud_hubs WHERE id=$1 AND revoked_at IS NULL AND broker_state='active'",
      [id],
    );
    return Boolean(result.rowCount);
  }

  async active(homeId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ id: string }>(
      "SELECT id FROM cloud_hubs WHERE home_id=$1 AND revoked_at IS NULL AND broker_state='active'",
      [homeId],
    );
    return rows[0]?.id ?? null;
  }

  async hubs(homeId: string): Promise<HubRecord[]> {
    const { rows } = await this.db.query<HubRecord>(
      "SELECT id,home_id,name,revoked_at,last_seen_at FROM cloud_hubs WHERE home_id=$1 AND broker_state<>'provisioning' ORDER BY created_at DESC",
      [homeId],
    );
    return rows;
  }

  async saveSnapshot(id: string, view: CloudHubView): Promise<void> {
    if (!view.snapshot || !view.lastSeenAt) return;
    const data = JSON.stringify(recentSnapshot(view.snapshot));
    if (Buffer.byteLength(data) > CLOUD_MAX_PACKET) return;
    await this.db.query(
      "UPDATE cloud_hubs SET snapshot=$2,snapshot_at=$3,last_seen_at=$3 WHERE id=$1 AND revoked_at IS NULL AND broker_state='active' AND (snapshot_at IS NULL OR snapshot_at+interval '15 seconds'<=$3::timestamptz)",
      [id, data, view.lastSeenAt],
    );
  }

  async cached(homeId: string) {
    const { rows } = await this.db.query<{ snapshot: unknown; last_seen_at: Date | null }>(
      "SELECT snapshot,last_seen_at FROM cloud_hubs WHERE home_id=$1 AND revoked_at IS NULL AND broker_state='active'",
      [homeId],
    );
    const latest = rows[0];
    return latest?.snapshot
      ? { snapshot: latest.snapshot, lastSeenAt: latest.last_seen_at?.toISOString() ?? null }
      : null;
  }
}
