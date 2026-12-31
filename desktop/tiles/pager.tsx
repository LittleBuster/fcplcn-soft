/**
 * @file pager.tsx
 * @brief Accessible dashboard page navigation.
 */
import { useEffect, useRef } from 'preact/hooks';
import '../../hub/web/src/styles/tile-pager.css';
import './pager.css';

interface PagerProps {
  label: string;
  page: number;
  pages: number;
  onTurn(next: number): void;
  surface: HTMLElement;
}

/** One gesture per trackpad motion. Never turn the list behind an open dialog. */
export function Pager({ label, page, pages, onTurn, surface }: PagerProps) {
  const turn = useRef(onTurn);
  turn.current = onTurn;
  const position = useRef(page);
  position.current = page;
  useEffect(() => {
    const root = surface.getRootNode() as Document | ShadowRoot;
    const owner = surface.closest('dialog');
    const blocked = () =>
      !surface.clientHeight ||
      // The security panel itself is a shadow root mounted inside Home's dialog.
      (root instanceof ShadowRoot &&
        Array.from(document.querySelectorAll('dialog[open]')).some(
          (dialog) => !dialog.contains(root.host),
        )) ||
      Array.from(root.querySelectorAll('dialog[open]')).some(
        (dialog) => dialog !== owner && !dialog.contains(owner),
      );
    function keyboard(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.altKey ||
        event.ctrlKey ||
        event.shiftKey ||
        !['ArrowLeft', 'ArrowRight'].includes(event.key) ||
        blocked() ||
        root.activeElement?.matches('input, textarea, select, [contenteditable], [role="slider"]')
      )
        return;
      event.preventDefault();
      turn.current(position.current + (event.key === 'ArrowRight' ? 1 : -1));
    }
    let distance = 0;
    let last = 0;
    function wheel(event: WheelEvent) {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.defaultPrevented ||
        blocked() ||
        (event.target as Element).closest('input, textarea, select, [contenteditable]')
      )
        return;
      const vertical = Math.abs(event.deltaY) > Math.abs(event.deltaX);
      if (vertical) {
        const scrollable = (event.target as Element).closest(
          '.leak-sensors, .equipment-card, .camera-error, #panel-controllers, .hardware-area',
        );
        if (scrollable && scrollable.scrollHeight > scrollable.clientHeight + 1) return;
      }
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!delta) return;
      event.preventDefault();
      if (event.timeStamp - last > 150 || Math.sign(delta) !== Math.sign(distance)) distance = 0;
      last = event.timeStamp;
      if (Math.abs(distance) >= 40) return;
      distance += delta * (event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? 100 : 1);
      if (Math.abs(distance) >= 40) turn.current(position.current + Math.sign(distance));
    }
    document.addEventListener('keydown', keyboard);
    surface.addEventListener('wheel', wheel, { passive: false });
    return () => {
      document.removeEventListener('keydown', keyboard);
      surface.removeEventListener('wheel', wheel);
    };
  }, [surface]);

  function arrow(direction: -1 | 1) {
    const previous = direction < 0;
    const caption = previous ? 'Предыдущая страница' : 'Следующая страница';
    return (
      <button
        type="button"
        class="page-arrow"
        data-step-page={direction}
        aria-label={caption}
        title={caption}
        onClick={() => onTurn(page + direction)}
        disabled={previous ? page === 0 : page === pages - 1}
      >
        <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
          <path d={previous ? 'm15 6-6 6 6 6' : 'm9 6 6 6-6 6'} />
        </svg>
      </button>
    );
  }
  const first = Math.max(0, Math.min(page - 4, pages - 9));
  return (
    <nav class="tile-pager" aria-label={'Страницы · ' + label}>
      {arrow(-1)}
      {Array.from({ length: Math.min(pages, 9) }, (_, index) => {
        const i = first + index;
        return (
          <button
            type="button"
            class="page-dot"
            data-page-index={i}
            key={i}
            aria-current={page === i ? 'page' : 'false'}
            aria-label={'Страница ' + (i + 1) + ' из ' + pages}
            title={'Страница ' + (i + 1)}
            onClick={() => onTurn(i)}
          />
        );
      })}
      {pages > 9 && (
        <span class="page-count">
          {page + 1} / {pages}
        </span>
      )}
      {arrow(1)}
    </nav>
  );
}
