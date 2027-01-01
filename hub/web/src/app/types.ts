/**
 * @file types.ts
 * @brief Типы навигации и единственного уведомления панели хаба.
 */
export const systemPages = {
  backup: '#system/backup',
  restore: '#system/backup/restore',
  monitoring: '#system/monitoring',
} as const;

export type View =
  | 'pult'
  | 'overview'
  | 'devices'
  | 'new-devices'
  | 'activity'
  | 'scenes'
  | 'cameras'
  | 'cloud'
  | keyof typeof systemPages
  | 'account';

/** @brief Проверяет, относится ли текущий экран к системным настройкам. */
export function isSystemPage(view: View): view is keyof typeof systemPages {
  return Object.hasOwn(systemPages, view);
}

export type Notice = { tone: 'success' | 'error' | 'warning'; text: string };
