/**
 * @file types.ts
 * @brief Типы оболочки облачной панели и её адресованных операций.
 */
import type { CloudSession, HomeDetail, HomeView } from '../../../shared/api.js';

export const cloudViews = [
  'control',
  'cameras',
  'access',
  'connection',
  'history',
  'account',
  'firmware',
  'telegram',
  'users',
  'monitoring',
  'notifications',
] as const;
export type CloudView = (typeof cloudViews)[number];
export type Notice = { kind: 'error' | 'success' | 'warning'; text: string };
export type CloudAction = <T = unknown>(
  path: string,
  body?: unknown,
  method?: string,
  success?: string,
) => Promise<T | undefined>;

/** Поколение исключает поздние ответы прежнего дома или прежней сессии. */
export interface CloudLifetime {
  mounted: { current: boolean };
  generation: { current: number };
}

export interface SessionModel {
  session: CloudSession | null;
  refreshSession: () => Promise<void>;
  acceptSession: (value: CloudSession) => void;
  logout: () => Promise<void>;
}

export interface HomeDataModel {
  homes: HomeView[];
  selected: string;
  selectedRef: { current: string };
  detail: HomeDetail | null;
  refresh: () => Promise<void>;
  selectHome: (id: string) => void;
  clear: (resetSelection?: boolean) => void;
}
