/**
 * @file tile-grid.tsx
 * @brief Связь между компонентами Preact и постраничной сеткой пульта.
 */
import { render, type VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { Icon } from '../../icons';
import { portal } from '../../portal';
import type { DashboardTile } from './model';
import { layoutScope } from './layout-api';
import { TilePages } from './pages.mts';
import '../../styles/tile-pager.css';
import './tile-grid.css';

interface GridProps {
  tiles: DashboardTile[];
  filtered: boolean;
  saving: boolean;
  draw: (tile: DashboardTile) => VNode;
  move: (from: number, to: number) => boolean;
}

/**
 * @brief Восстанавливает проверенную позицию в сетке для выбранного дома.
 * Store only the screen anchor here. The order itself always comes from the server.
 */
function lastPosition(key: string) {
  try {
    const n = Number(localStorage.getItem(key));
    if (Number.isInteger(n) && n >= 0 && n < 2048) return n;
  } catch {
    /* Storage may be disabled in an embedded browser. */
  }
  return 0;
}

/**
 * @brief Измеряет доступную высоту пульта в окне родительской страницы.
 * Measure the outer page independently of the iframe height, which follows its content.
 */
function sizePortal(main: HTMLElement) {
  if (!portal || !window.frameElement) return;
  const frame = window.frameElement;
  const parent = window.parent;
  /** @brief Синхронизирует размеры сетки с видимой областью портала. */
  const measure = () => {
    const top = frame.getBoundingClientRect().top + parent.scrollY;
    main.style.setProperty('--pult-viewport', Math.max(0, parent.innerHeight - top) + 'px');
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(parent.document.body);
  parent.addEventListener('resize', measure);
  return () => {
    observer.disconnect();
    parent.removeEventListener('resize', measure);
    main.style.removeProperty('--pult-viewport');
  };
}

/** @brief The shared pager owns the visible slice, Preact keeps the cards and their dialogs live. */
export function TileGrid(props: GridProps) {
  const grid = useRef<HTMLDivElement>(null);
  const pager = useRef<TilePages<DashboardTile> | null>(null);
  const latest = useRef(props);
  const placement = useRef<{ index: number; keyboard: boolean } | null>(null);
  latest.current = props;
  useLayoutEffect(() => {
    const node = grid.current!;
    const release = sizePortal(node.closest<HTMLElement>('.main-content')!);
    const key = 'fcplcn.pult.anchor.' + layoutScope();
    /** @brief Сохраняет позицию только для полного списка плиток. */
    function remember(index: number) {
      if (latest.current.filtered) return;
      try {
        localStorage.setItem(key, String(index));
      } catch {
        /* Optional local hint. */
      }
    }
    pager.current = new TilePages(node, props.tiles, props.filtered ? 0 : lastPosition(key), {
      blocked: () => false,
      draw: (cards) => render(cards.map(latest.current.draw), node),
      remember,
      reorder: (from, to, _capacity, keyboard) => {
        if (latest.current.saving || !latest.current.move(from, to)) return;
        placement.current = { index: to, keyboard };
        remember(to);
      },
    });
    return () => {
      release?.();
      pager.current?.dispose();
      pager.current = null;
      render(null, node);
    };
  }, []);
  useLayoutEffect(() => {
    const target = placement.current;
    placement.current = null;
    pager.current?.update(props.tiles, target?.index);
    if (target) {
      const tile = grid.current?.querySelector<HTMLElement>(`[data-slot="${target.index}"]`);
      if (target.keyboard) tile?.focus({ preventScroll: true });
      tile?.classList.add('just-placed');
      tile?.addEventListener('animationend', () => tile.classList.remove('just-placed'), {
        once: true,
      });
    }
  });
  return (
    <div
      class={`tile-window${props.saving ? ' saving' : ''}`}
      role="group"
      aria-busy={props.saving}
    >
      <div ref={grid} class="pult-controls paged" />
      <div class="edge-prompt previous" aria-hidden="true">
        <Icon name="back" />
      </div>
      <div class="edge-prompt next" aria-hidden="true">
        <Icon name="arrow" />
      </div>
    </div>
  );
}
