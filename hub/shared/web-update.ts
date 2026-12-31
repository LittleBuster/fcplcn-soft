/**
 * @file web-update.ts
 * @brief Public state of an update to one hub or cloud installation. No host paths or credentials.
 */
export interface WebUpdate {
  status: 'disabled' | 'checking' | 'current' | 'available' | 'updating' | 'done' | 'error';
  current: string;
  version?: string;
  currentVersion?: string;
  availableVersion?: string;
  repository?: string;
  checkedAt?: string;
  message?: string;
  progress?: number;
  job?: string;
}
