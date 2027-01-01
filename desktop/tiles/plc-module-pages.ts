/**
 * @file plc-module-pages.ts
 * @brief Module tabs and port assignment hints.
 */
/** Keep the PLC's complete editable list mounted so saving always includes every page. */
import { h, render } from 'preact';
import { pageWindow } from '../../hub/web/src/features/pult/layout.mts';
import { Pager } from './pager';
import './plc-module-pages.css';

/** @brief Display port details for the selected module. */
function setupPortHelp() {
  const hint = document.querySelector<HTMLElement>('.controllers-port-hint')!;
  hint.popover = 'auto';
  hint.classList.add('module-help');
  const help = document.createElement('button');
  help.type = 'button';
  help.className = 'text-button ports-help';
  help.textContent = 'О портах';
  help.popoverTargetElement = hint;
  document.getElementById('reload-config')!.before(help);
}

/** @brief Connect module pages and the shared navigation controls. */
export function setupModulePages() {
  const panel = document.getElementById('panel-controllers')!;
  const lifetime = new AbortController();
  const dispose: (() => void)[] = [];
  for (const grid of panel.querySelectorAll<HTMLElement>('.socket-grid, .controller-grid')) {
    const gallery = grid.classList.contains('controller-grid');
    if (gallery) {
      if (window.panelItem) continue;
      setupPortHelp();
    }
    const controls = document.createElement('div');
    controls.className = 'module-pager';
    const bar = grid.nextElementSibling;
    if (bar?.matches('.socket-save-bar,.form-footer') && bar.firstElementChild)
      bar.firstElementChild.after(controls);
    else grid.after(controls);
    let position = 0;
    function update(target?: Element | null) {
      if (!grid.clientWidth) return;
      // Unsupported modules are hidden by the PLC. Paging must not change its hidden flags.
      const cards = Array.from(grid.children).filter(
        (card) => !gallery || !card.hasAttribute('hidden'),
      );
      const capacity = getComputedStyle(grid).gridTemplateColumns.split(' ').length * 2;
      const selected = target ? cards.findIndex((card) => card.contains(target)) : -1;
      if (selected !== -1) position = selected;
      const { page, pages, start, end } = pageWindow(cards.length, capacity, position);
      position = start;
      cards.forEach((card, index) => {
        card.classList.toggle('module-off-page', index < start || index >= end);
      });
      const heading = grid.closest('form')?.parentElement?.querySelector('h2');
      render(
        pages > 1
          ? h(Pager, {
              label: gallery ? 'Контроллеры' : heading?.textContent?.trim() || 'Настройки',
              page,
              pages,
              surface: grid,
              onTurn(next) {
                if (next < 0 || next >= pages) return;
                position = next * capacity;
                update();
                panel.scrollTop = 0;
              },
            })
          : null,
        controls,
      );
    }

    // Firmware focuses new entries and the target of an irrigation shortcut.
    const refresh = () => update(grid.querySelector('dialog[open]') ?? document.activeElement);
    const resize = new ResizeObserver(refresh);
    const changes = new MutationObserver(refresh);
    resize.observe(grid);
    if (gallery) {
      for (const tile of grid.children) changes.observe(tile, { attributeFilter: ['hidden'] });
    } else changes.observe(grid, { childList: true });
    grid.addEventListener('focusin', refresh, { signal: lifetime.signal });
    grid.addEventListener(
      'invalid',
      (event) => {
        if (event.target === grid.closest('form')?.querySelector(':invalid'))
          update(event.target as Element);
      },
      { capture: true, signal: lifetime.signal },
    );
    dispose.push(() => {
      resize.disconnect();
      changes.disconnect();
      render(null, controls);
    });
  }
  window.addEventListener(
    'pagehide',
    () => {
      lifetime.abort();
      for (const clean of dispose) clean();
    },
    { once: true },
  );
}
