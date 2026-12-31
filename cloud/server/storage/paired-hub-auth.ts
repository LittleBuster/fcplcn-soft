/**
 * @file paired-hub-auth.ts
 * @brief Authenticate a paired hub against the current home binding in the caller's transaction.
 */
import { timingSafeEqual } from 'node:crypto';
import type { SQL } from '../db.js';
import { CloudError, uuid } from '../errors.js';
import { digest } from '../totp.js';

/** @brief Check that the supplied credentials belong to a currently authorized hub. */
export async function authenticatePairedHub(
  sql: SQL,
  input: Record<string, unknown>,
  authorization: unknown,
) {
  if (
    !uuid(input.hubId) ||
    typeof input.installationId !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(input.installationId) ||
    typeof authorization !== 'string' ||
    !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(authorization)
  )
    throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
  const { rows } = await sql.query<{ home_id: string; broker_secret_hash: string }>(
    `SELECT home_id, broker_secret_hash FROM cloud_hubs
     WHERE id=$1 AND installation_id=$2 AND broker_state='active' AND revoked_at IS NULL
       AND broker_secret_hash IS NOT NULL FOR SHARE`,
    [input.hubId, input.installationId],
  );
  const hub = rows[0],
    supplied = Buffer.from(digest(authorization.slice(7)));
  const expected = hub && Buffer.from(hub.broker_secret_hash);
  if (!expected || expected.length !== supplied.length || !timingSafeEqual(expected, supplied))
    throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
  return { homeId: hub.home_id, hubId: input.hubId };
}
