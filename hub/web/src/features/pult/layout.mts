/**
 * @file layout.mts
 * @brief Порядок каналов и расчёт диапазона плиток видимой страницы.
 */
type Channel = { id: string };

/**
 * @brief Восстанавливает порядок по идентификаторам и добавляет новые каналы в конец.
 * The cloud stores stable channel IDs, never a screen-dependent row or page number.
 */
export function orderedTiles<T extends Channel>(devices: T[], order: string[]): T[] {
  const ranks = new Map(order.map((id, i) => [id, i]));
  /** @brief Возвращает позицию канала или общий ранг для ещё не размещённых плиток. */
  const rank = (d: T) => ranks.get(d.id) ?? order.length;
  return [...devices].sort((a, b) => rank(a) - rank(b));
}

/** @brief Перемещает плитку в отфильтрованном списке, сохраняя места скрытых каналов. */
export function moveTile(
  order: string[],
  devices: Channel[],
  visible: Channel[],
  from: number,
  to: number,
): string[] | null {
  if (!Number.isInteger(to) || to < 0 || to >= visible.length || from === to || !visible[from])
    return null;
  const ids = new Set(visible.map((d) => d.id));
  const rearranged = [...ids];
  if (rearranged.length !== visible.length) return null;
  rearranged.splice(to, 0, ...rearranged.splice(from, 1));
  let all = [...new Set([...order, ...devices.map((d) => d.id)])];
  if (all.length > 2048) {
    const live = new Set(devices.map((d) => d.id));
    all = all.filter((id) => live.has(id));
  }
  let index = 0;
  return all.map((id) => (ids.has(id) ? rearranged[index++] : id));
}

/** @brief Вычисляет допустимую страницу и границы видимого диапазона плиток. */
export function pageWindow(count: number, capacity: number, position: number) {
  const pages = Math.max(1, Math.ceil(count / capacity));
  const page = Math.min(pages - 1, Math.max(0, Math.floor(position / capacity)));
  const start = page * capacity;
  return { page, pages, start, end: Math.min(count, start + capacity) };
}
