/**
 * @file collection.tsx
 * @brief Paged collections and detail dialogs.
 */
/** Fixed-viewport lists and native dialogs for the Home shadow roots. */
import { toChildArray, type ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { pageWindow } from '../../hub/web/src/features/pult/layout.mts';
import { Icon, type IconName } from '../../hub/web/src/icons';
import { Pager } from './pager';
import './collection.css';

interface CollectionProps {
  label: string;
  className?: string;
  resetKey?: string;
  /** Minimum height of the whole collection for two rows, including the pager. */
  twoRowHeight?: number;
  children: ComponentChildren;
}

/** @brief Paginate items according to the available space. */
export function Collection({
  label,
  className = '',
  resetKey,
  twoRowHeight = 450,
  children,
}: CollectionProps) {
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const cards = toChildArray(children);
  const [dimensions, setDimensions] = useState({ columns: 3, rows: 2 });
  const [position, setPosition] = useState(0);
  const { rows } = dimensions;
  const capacity = dimensions.columns * rows;
  const { page, pages, start, end } = pageWindow(cards.length, capacity, position);
  const touch = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (!surface) return;
    const observer = new ResizeObserver(
      ([
        {
          contentRect: { width, height },
        },
      ]) => {
        if (!width || !height) return;
        const modal = grid.current?.querySelector('.collection-cell:has(dialog[open])');
        if (modal) setPosition(Array.prototype.indexOf.call(grid.current!.children, modal));
        const columns = Math.max(1, Math.floor((width + 14) / 320));
        // Measure the whole list, including any pager, so it cannot make its own row disappear.
        const rows = height >= twoRowHeight ? 2 : 1;
        setDimensions((old) =>
          old.columns === columns && old.rows === rows ? old : { columns, rows },
        );
      },
    );
    observer.observe(surface);
    return () => observer.disconnect();
  }, [surface, twoRowHeight]);
  useLayoutEffect(() => setPosition(0), [resetKey]);
  // Clamp after a deletion, without resetting to page one on a telemetry update.
  useLayoutEffect(() => {
    if (position >= cards.length) setPosition(start);
  }, [position, cards.length, start]);

  function turn(next: number) {
    if (next < 0 || next >= pages || next === page) return;
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
      grid.current?.animate(
        [
          { transform: 'translateX(' + (next > page ? 48 : -48) + 'px)', opacity: 0.3 },
          { transform: 'translateX(0)', opacity: 1 },
        ],
        { duration: 190, easing: 'ease-out' },
      );
    setPosition(next * capacity);
  }

  return (
    <div class="collection" ref={setSurface} role="region" aria-label={label}>
      <div
        class="collection-window"
        onPointerDown={(e) => {
          touch.current =
            e.isPrimary &&
            e.pointerType === 'touch' &&
            (e.target as Element).closest('dialog') === e.currentTarget.closest('dialog')
              ? e.clientX
              : null;
        }}
        onPointerCancel={() => (touch.current = null)}
        onPointerUp={(e) => {
          const x = touch.current;
          touch.current = null;
          if (x !== null && Math.abs(e.clientX - x) > 55) turn(page + Math.sign(x - e.clientX));
        }}
      >
        <div
          ref={grid}
          class={'collection-grid ' + className}
          style={{ '--columns': dimensions.columns, '--rows': rows }}
        >
          {cards.map((card, index) => (
            <div
              class="collection-cell"
              key={typeof card === 'object' ? card.key : index}
              hidden={index < start || index >= end}
            >
              {card}
            </div>
          ))}
        </div>
      </div>
      {pages > 1 && surface && (
        <Pager label={label} page={page} pages={pages} onTurn={turn} surface={surface} />
      )}
    </div>
  );
}

interface SheetProps {
  title: string;
  subtitle?: string;
  icon: IconName;
  className?: string;
  onClose(): void;
  busy?: boolean;
  actions?: ComponentChildren;
  children: ComponentChildren;
  footer?: ComponentChildren;
}

/** @brief Present a controller detail dialog. */
export function Sheet({
  title,
  subtitle,
  icon,
  className = '',
  onClose,
  busy,
  actions,
  children,
  footer,
}: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      class={'collection-sheet ' + className}
      ref={ref}
      aria-labelledby={heading}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header class="collection-sheet-head">
        <span class="collection-sheet-symbol">
          <Icon name={icon} />
        </span>
        <div class="collection-sheet-title">
          <h2 id={heading}>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {actions}
        <button
          type="button"
          class="collection-close"
          aria-label="Закрыть"
          title="Закрыть"
          disabled={busy}
          onClick={onClose}
        >
          <svg
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </header>
      <div class="collection-sheet-body">{children}</div>
      {footer && <footer class="collection-sheet-foot">{footer}</footer>}
    </dialog>
  );
}
