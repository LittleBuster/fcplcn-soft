/**
 * @file use-portal-height.ts
 * @brief Размер встроенного портала определяется его собственным содержимым.
 */
import { useEffect } from 'preact/hooks';
import { portal, homeId } from '../portal';

/** @brief Передаёт родителю фактическую высоту без обратной зависимости от размера iframe. */
export function usePortalHeight() {
  // Высота встроенного портала зависит от содержимого, а не от размеров родительского окна.
  useEffect(() => {
    if (!portal) return;
    document.documentElement.dataset.cloudPortal = 'true';
    const root = document.getElementById('app')!;
    let lastHeight = 0;
    let lastPaged = false;
    /** @brief Передаёт родительскому окну высоту содержимого портала. */
    const report = () => {
      // Измеряем собственное содержимое: высота iframe не должна увеличивать результат измерения.
      const height = Math.ceil(Math.max(root.scrollHeight, root.getBoundingClientRect().height));
      const paged = Boolean(root.querySelector('.pult-equipment .tile-window'));
      if (height === lastHeight && paged === lastPaged) return;
      lastHeight = height;
      lastPaged = paged;
      window.parent.postMessage(
        {
          type: 'fcplcn:portal-height',
          homeId,
          height,
          paged,
        },
        window.location.origin,
      );
    };
    const observer = new ResizeObserver(report);
    observer.observe(root);
    report();
    return () => observer.disconnect();
  }, []);
}
