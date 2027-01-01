/**
 * @file use-portal-viewport.ts
 * @brief Границы видимой части встроенной облачной панели.
 */
import { useLayoutEffect, useState } from 'preact/hooks';
import { portal } from '../portal';

const zeroInsets = { top: 0, bottom: 0 };

/** @brief Учитывает прокрутку родительского окна панели, высота которой равна высоте содержимого. */
export function usePortalViewport(active: boolean) {
  const [insets, setInsets] = useState(zeroInsets);

  useLayoutEffect(() => {
    if (!active || !portal) {
      setInsets(zeroInsets);
      return;
    }

    // Portal documents are same-origin; an unexpected embedding must remain harmless.
    let frame: Element | null;
    let parentWindow: Window;
    let viewport: VisualViewport | null;
    try {
      frame = window.frameElement;
      parentWindow = window.parent;
      viewport = parentWindow.visualViewport;
      if (!frame || parentWindow === window) return;
    } catch {
      return;
    }

    let pending = 0;
    /** @brief Находит видимые границы встроенной страницы в координатах окна. */
    const measure = () => {
      pending = 0;
      try {
        const frameTop = frame!.getBoundingClientRect().top;
        const visibleTop = viewport?.offsetTop ?? 0;
        const visibleBottom = visibleTop + (viewport?.height ?? parentWindow.innerHeight);
        const top = Math.max(0, visibleTop - frameTop);
        const bottom = Math.max(0, window.innerHeight + frameTop - visibleBottom);
        setInsets((last) => (last.top === top && last.bottom === bottom ? last : { top, bottom }));
      } catch {
        setInsets(zeroInsets);
      }
    };
    /** @brief Объединяет изменения размеров в одно измерение за кадр. */
    const schedule = () => {
      if (!pending) pending = window.requestAnimationFrame(measure);
    };

    measure();
    parentWindow.addEventListener('scroll', schedule, true);
    parentWindow.addEventListener('resize', schedule);
    window.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    viewport?.addEventListener('resize', schedule);
    return () => {
      if (pending) window.cancelAnimationFrame(pending);
      try {
        parentWindow.removeEventListener('scroll', schedule, true);
        parentWindow.removeEventListener('resize', schedule);
      } catch {
        // The parent may have navigated away from the same-origin portal.
      }
      window.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      viewport?.removeEventListener('resize', schedule);
    };
  }, [active]);

  return insets;
}
