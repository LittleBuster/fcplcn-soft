/**
 * @file local-plc-search.tsx
 * @brief Поиск в сети подключённого хаба для облака и FCPLCn Home.
 */
import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef } from 'preact/hooks';
import { useHistoryDialog } from '../hooks/use-history-dialog';
import { Icon } from '../icons';

/** @brief Запускает поиск ПЛК в локальной сети со стороны хаба. */
export function LocalPlcSearch({
  homeName,
  onClose,
  children,
}: {
  homeName?: string;
  onClose: () => void;
  children: ComponentChildren;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    // Leave room for the board pictures below the cloud's house selector.
    const frame = window.frameElement;
    if (frame && frame.getBoundingClientRect().top > window.parent.innerHeight * 0.2) {
      frame.scrollIntoView({ block: 'start' });
    }
  }, []);
  useHistoryDialog(dialog);

  return (
    <dialog
      class="local-plc-search"
      ref={dialog}
      aria-labelledby={title}
      onClose={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header>
        <Icon name="wifi" />
        <div>
          <h2 id={title}>Поиск ПЛК в локальной сети</h2>
          {homeName && <p>{homeName}</p>}
        </div>
        <button
          type="button"
          class="icon-button"
          aria-label="Закрыть поиск ПЛК"
          onClick={() => dialog.current?.close()}
        >
          ×
        </button>
      </header>
      {children}
    </dialog>
  );
}
