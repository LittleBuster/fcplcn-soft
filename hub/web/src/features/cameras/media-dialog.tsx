/** @file Окно снимка или видео в видимой области страницы хаба и облака. */
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef } from 'preact/hooks';
import { cameraQuality, type CameraQuality } from '../../../../shared/cameras.js';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { portal } from '../../portal';

export function CameraMediaDialog({
  name,
  close,
  quality,
  qualityLabel,
  changeQuality,
  qualityDisabled = false,
  children,
}: {
  name: string;
  close: () => void;
  quality: CameraQuality;
  qualityLabel: string;
  changeQuality: (quality: CameraQuality) => void;
  qualityDisabled?: boolean;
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

  function dismiss() {
    dialog.current?.close();
    if (previousScroll.current !== null)
      window.parent.scrollTo({ top: previousScroll.current, behavior: 'instant' });
    close();
  }

  return (
    <dialog
      class="camera-media-dialog"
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
          <select
            aria-label={qualityLabel}
            value={quality}
            disabled={qualityDisabled}
            onChange={(event) => {
              const { value } = event.currentTarget;
              if (cameraQuality(value)) changeQuality(value);
            }}
          >
            <option value="low">Низкое качество</option>
            <option value="medium">Среднее качество</option>
            <option value="high">Высокое качество</option>
          </select>
          <button type="button" class="button secondary" onClick={dismiss}>
            Закрыть
          </button>
        </div>
      </header>
      {children}
    </dialog>
  );
}
