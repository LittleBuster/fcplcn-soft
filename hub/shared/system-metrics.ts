/** Host resource graphs. Timestamps are Unix milliseconds, rates are bytes per second. */
export type SystemPeriod = 'live' | 'hour' | 'day' | 'week';
export const liveIntervalMs = 2_000;
export const liveWindowMs = 60_000;
export const systemMetricsPath = '/system/metrics';

export interface SystemPoint {
  at: number;
  cpuPercent: number | null;
  memoryPercent: number;
  diskPercent: number;
  readBps: number | null;
  writeBps: number | null;
}

export interface SystemSample extends SystemPoint {
  system: 'macos' | 'linux' | 'docker' | 'other';
  cores: number;
  memoryTotal: number;
  memoryAvailable: number;
  diskTotal: number;
  diskAvailable: number;
}

export interface SystemMetricsView {
  period: SystemPeriod;
  now: number;
  intervalMs: number;
  current: SystemSample | null;
  hostUnavailable?: boolean;
  points: SystemPoint[];
}

export function isSystemPeriod(value: unknown): value is SystemPeriod {
  return value === 'live' || value === 'hour' || value === 'day' || value === 'week';
}

export function systemPeriod(query: URLSearchParams): SystemPeriod | undefined {
  if (query.size === 0) return 'hour';
  const period = query.get('period');
  return query.size === 1 && isSystemPeriod(period) ? period : undefined;
}

export const invalidSystemPeriod = 'Выберите «Сейчас», «Час», «Сутки» или «Неделя»';
