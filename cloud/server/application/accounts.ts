/** @file Compose one account and home service per cloud database. */
import { CloudAuth } from '../auth.js';
import type { CloudConfig } from '../config.js';
import type { CloudDatabase } from '../db.js';
import { CloudHomes } from '../users.js';

export function createCloudAccounts(db: CloudDatabase, config: CloudConfig) {
  const auth = new CloudAuth(db, config.secureCookies, config.setupKey, config.masterKey);
  const homes = new CloudHomes(db, auth);
  let readiness: Promise<void> | undefined;
  // Embedded servers may be constructed before their database migration.
  const initialize = () => (readiness ??= auth.initializeDefaultAdmin());
  return { auth, homes, initialize };
}
