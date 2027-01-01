/**
 * @file use-history-dialog.ts
 * @brief Keep graph dialogs inside the visible portion of the cloud portal.
 */
import type { RefObject } from 'preact';
import { useEffect } from 'preact/hooks';
import { portal } from '../portal';
import '../styles/history-dialog.css';

/** @brief Размещает окно истории в доступной части локальной панели или портала. */
export function useHistoryDialog(dialog: RefObject<HTMLDialogElement | null>, open = true) {
  useEffect(() => {
    const element = dialog.current;
    if (!element || !open) return;
    const frame = portal ? window.frameElement : null;
    const outer = window.parent;
    const viewport = frame ? outer.visualViewport : null;
    /** @brief Вычисляет пересечение окна портала с видимой частью родительской страницы. */
    const position = () => {
      if (!frame) return;
      const bounds = frame.getBoundingClientRect();
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (viewport?.height ?? outer.innerHeight);
      const top = Math.max(0, viewportTop - bounds.top);
      const bottom = Math.min(window.innerHeight, viewportBottom - bounds.top);
      if (bottom <= top) return;
      const margin = Math.min(12, (bottom - top) / 8);
      element.style.setProperty('--history-dialog-top', `${top + margin}px`);
      element.style.setProperty(
        '--history-dialog-bottom',
        `${window.innerHeight - bottom + margin}px`,
      );
      element.style.setProperty('--history-dialog-max-height', `${bottom - top - 2 * margin}px`);
    };
    if (frame) {
      position();
      element.classList.add('history-dialog-in-frame');
      outer.addEventListener('scroll', position, true);
      outer.addEventListener('resize', position);
      window.addEventListener('resize', position);
      viewport?.addEventListener('scroll', position);
      viewport?.addEventListener('resize', position);
    }
    element.showModal();
    return () => {
      if (element.open) element.close();
      if (frame) {
        element.classList.remove('history-dialog-in-frame');
        outer.removeEventListener('scroll', position, true);
        outer.removeEventListener('resize', position);
        window.removeEventListener('resize', position);
        viewport?.removeEventListener('scroll', position);
        viewport?.removeEventListener('resize', position);
      }
    };
  }, [dialog, open]);
}
