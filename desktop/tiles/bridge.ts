/** The embedded hub components can read a chart only for a tile in the selected home.
 * No general HTTP transport or controller management is exposed in the renderer.
 */
export const portal = false;
export const canControl = false;
export const canConfigure = false;
type Period = 'day' | 'week';
export type HistoryReader = (id: string, period: Period) => Promise<unknown>;
let routes = new Map<string, string>();
let historyReader: HistoryReader | undefined;

export function bindHistory(paths: Map<string, string>, read?: HistoryReader) {
  routes = paths;
  historyReader = read;
}

export async function api<T>(url: string, options: RequestInit = {}): Promise<T> {
  const [route, query] = url.split('?', 2);
  const channel = routes.get(route);
  const period = query === 'period=day' ? 'day' : query === 'period=week' ? 'week' : null;
  if (!channel || !period || !historyReader || (options.method && options.method !== 'GET'))
    throw new Error('График недоступен.');
  options.signal?.throwIfAborted();
  try {
    const result = await historyReader(channel, period);
    options.signal?.throwIfAborted();
    return result as T;
  } catch (error) {
    throw new Error((error as Error)?.message || 'Не удалось получить историю.');
  }
}

// The shared leak card also has a valve editor outside the dashboard. Never enable it here.
export function jsonBody(): never {
  throw new Error('Управление краном недоступно.');
}
