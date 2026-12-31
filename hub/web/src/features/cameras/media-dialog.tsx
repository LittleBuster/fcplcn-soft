/**
 * @file media-dialog.tsx
 * @brief Окно снимка или видео в видимой области страницы хаба и облака.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef } from 'preact/hooks';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { portal } from '../../portal';

/** @brief Размещает снимок или видео в пределах видимой области портала. */
export function CameraMediaDialog({
  name,
  close,
  archive = false,
  actions,
  children,
}: {
  name: string;
  close: () => void;
  archive?: boolean;
  actions?: ComponentChildren;
  children: ComponentChildren;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const previousScroll = useRef<number | null>(null);
  useEffect(() => {
    const frame = portal ? window.frameElement : null;
    if (!frame) return;
    const viewportTop = window.parent.visualViewport?.offsetTop ?? 0;
    if (frame.getBoundingClientRect().top <= viewportTop) return;
    previousScroll.current = window.parent.scrollY;
    frame.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, []);
  useHistoryDialog(dialog);

  /** @brief Закрывает просмотр и возвращает прежнее положение страницы. */
  function dismiss() {
    dialog.current?.close();
    if (previousScroll.current !== null)
      window.parent.scrollTo({ top: previousScroll.current, behavior: 'instant' });
    close();
  }

  return (
    <dialog
      class={`camera-media-dialog${archive ? ' camera-media-dialog--archive' : ''}`}
      ref={dialog}
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <header class="camera-media-header">
        <h2 id={title}>{name}</h2>
        <div class="camera-media-actions">
          {actions}
          <button type="button" class="button secondary" onClick={dismiss}>
            Закрыть
          </button>
        </div>
      </header>
      {children}
    </dialog>
  );
}
