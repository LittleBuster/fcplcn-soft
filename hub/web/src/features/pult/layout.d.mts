type Channel = { id: string };
export function orderedTiles<T extends Channel>(devices: T[], order: string[]): T[];
export function moveTile(
  order: string[],
  devices: Channel[],
  visible: Channel[],
  from: number,
  to: number,
): string[] | null;
export function pageWindow(
  count: number,
  capacity: number,
  position: number,
): { page: number; pages: number; start: number; end: number };
