/**
 * @file history-routes.ts
 * @brief Exact read-only graph routes and their only supported query parameter.
 */
export type HistoryPeriod = 'day' | 'week';

export type HistoryRoute =
  | { kind: 'meteo' | 'thermostats' | 'power'; deviceId: string; itemId: string }
  | { kind: 'heating' | 'runtime'; deviceId: string }
  | { kind: 'connection'; deviceId: string | null };

export const HISTORY_PERIOD_ERROR = 'Выберите график за сутки или за неделю';

/** @brief Accept only the supported daily and weekly chart ranges. */
export function isHistoryPeriod(value: unknown): value is HistoryPeriod {
  return value === 'day' || value === 'week';
}

/** @brief Read a single unambiguous period parameter. */
export function historyPeriodFromQuery(params: URLSearchParams): HistoryPeriod | undefined {
  if (params.size === 0) return 'day';
  const period = params.get('period');
  return params.size === 1 && isHistoryPeriod(period) ? period : undefined;
}

/** @brief Extract the history type and target from a supported chart URL. */
export function historyRoute(path: string): HistoryRoute | undefined {
  if (path === '/devices/connection-history') return { kind: 'connection', deviceId: null };
  const device =
    /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/(heating\/history|runtime\/history|connection-history)$/.exec(
      path,
    );
  if (device?.[0] === path)
    return {
      kind:
        device[2] === 'runtime/history'
          ? 'runtime'
          : device[2] === 'heating/history'
            ? 'heating'
            : 'connection',
      deviceId: device[1],
    };
  const item =
    /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/(meteo|thermostats|power)\/([a-zA-Z0-9_-]{1,32})\/history$/.exec(
      path,
    );
  if (item?.[0] === path)
    return {
      kind: item[2] === 'power' ? 'power' : item[2] === 'meteo' ? 'meteo' : 'thermostats',
      deviceId: item[1],
      itemId: item[3],
    };
}
