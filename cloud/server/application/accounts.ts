/**
 * @file accounts.ts
 * @brief Compose one account and home service per cloud database.
 */
import { CloudAuth } from '../auth.js';
import type { CloudConfig } from '../config.js';
import type { CloudDatabase } from '../db.js';
import { CloudHomes } from '../users.js';
import { CloudAuditResults } from '../storage/audit-results.js';

/** @brief Assemble account services using the application database and session configuration. */
export function createCloudAccounts(db: CloudDatabase, config: CloudConfig) {
  const auth = new CloudAuth(db, config.secureCookies, config.setupKey, config.masterKey);
  const homes = new CloudHomes(db, auth);
  const auditResults = new CloudAuditResults(config.dataDir, homes);
  let readiness: Promise<void> | undefined;
  // Embedded servers may be constructed before their database migration.
  const initialize = () => (readiness ??= auth.initializeDefaultAdmin());
  return { auth, homes, auditResults, initialize };
}
