/** @file Типы навигации и единственного уведомления панели хаба. */
export type View =
  | 'pult'
  | 'overview'
  | 'devices'
  | 'new-devices'
  | 'activity'
  | 'scenes'
  | 'cameras'
  | 'cloud'
  | 'backup'
  | 'restore'
  | 'account';
export type Notice = { tone: 'success' | 'error' | 'warning'; text: string };
