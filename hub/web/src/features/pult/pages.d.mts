export class TilePages<T extends { id: string; name: string }> {
  constructor(
    grid: HTMLElement,
    devices: T[],
    position: number,
    actions: {
      blocked: () => boolean;
      draw: (cards: T[]) => void;
      hold?: () => void;
      release?: () => void;
      remember: (index: number) => void;
      reorder: (from: number, to: number, capacity: number, keyboard: boolean) => void;
    },
  );
  position: number;
  update(devices: T[], position?: number): void;
  dispose(): void;
}
