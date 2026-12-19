// The cloud stores stable channel IDs, never a screen-dependent row or page number.
export function orderedTiles(devices, order) {
  const ranks = new Map(order.map((id, i) => [id, i]));
  const rank = (d) => ranks.get(d.id) ?? order.length;
  return [...devices].sort((a, b) => rank(a) - rank(b));
}

// Keep the slots of hidden and temporarily unavailable channels when a filter is active.
export function moveTile(order, devices, visible, from, to) {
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

export function pageWindow(count, capacity, position) {
  const pages = Math.max(1, Math.ceil(count / capacity));
  const page = Math.min(pages - 1, Math.max(0, Math.floor(position / capacity)));
  const start = page * capacity;
  return { page, pages, start, end: Math.min(count, start + capacity) };
}
