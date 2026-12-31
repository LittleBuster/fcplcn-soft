/**
 * @file plc-rs485.ts
 * @brief Serial bus configuration and paging.
 */
import { h, render } from 'preact';
import { pageWindow } from '../../hub/web/src/features/pult/layout.mts';
import { Pager } from './pager';
import './plc-rs485.css';

const byId = (id: string) => document.getElementById('rs485-' + id)!;

/** Preserve all bindings in the firmware form, even when only one page of them is shown. */
function paginate(list: Element, viewport: HTMLElement, label: string) {
  const pager = document.createElement('div');
  pager.className = 'rs485-pager';
  viewport.after(pager);
  let position = 0;
  function refresh(target?: Element | null) {
    if (!viewport.clientHeight) return;
    const rows = Array.from(list.children);
    if (!rows.length) {
      position = 0;
      render(null, pager);
      return;
    }
    const focused = target && rows.findIndex((row) => row.contains(target));
    if (focused != null && focused >= 0) position = focused;
    // Keep a full row visible below the table heading. If everything fits there is no footer.
    for (const row of rows) row.classList.remove('rs485-off');
    viewport.scrollTop = 0;
    const first = rows[0].getBoundingClientRect();
    const available = viewport.getBoundingClientRect().bottom + pager.offsetHeight - first.top;
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
    const pitch = first.height + gap;
    // The pager is 40px high. Its containing flexbox already reserves the gap.
    const capacity =
      rows.length * pitch > available + gap
        ? Math.max(1, Math.floor((available + gap - 40) / pitch))
        : rows.length;
    const { page, pages, start, end } = pageWindow(rows.length, capacity, position);
    position = start;
    rows.forEach((row, i) => row.classList.toggle('rs485-off', i < start || i >= end));
    render(
      pages > 1
        ? h(Pager, {
            label,
            page,
            pages,
            surface: viewport,
            onTurn(next) {
              if (next < 0 || next >= pages) return;
              position = next * capacity;
              refresh();
            },
          })
        : null,
      pager,
    );
  }
  // Existing firmware focuses an added channel and replaces all rows on a refresh.
  const sync = () => refresh(document.activeElement);
  const changes = new MutationObserver(sync);
  changes.observe(list, { childList: true });
  const resize = new ResizeObserver(sync);
  resize.observe(viewport);
  list.addEventListener('focusin', sync);
  return () => {
    list.removeEventListener('focusin', sync);
    changes.disconnect();
    resize.disconnect();
    render(null, pager);
  };
}

/** @brief Bind the serial bus configuration controls. */
export function setupRs485() {
  const form = byId('form');
  const port = form.querySelector<HTMLElement>('.content-grid')!;
  port.id = 'rs485-port';
  const diagnostics = byId('diagnostics') as HTMLDetailsElement;
  const nav = document.createElement('nav');
  nav.className = 'plc-groups';
  nav.setAttribute('aria-label', 'Разделы RS-485');
  form.before(nav);

  const sections = [
    ['port', 'Параметры порта', port],
    ['channels', 'Каналы данных', byId('channels-section')],
    ['controls', 'Управление', byId('controls-section')],
    ['diagnostics', 'Диагностика', diagnostics],
  ] as const;
  const entries = sections.map(([id, label, section]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.rs485Group = id;
    button.textContent = label;
    button.setAttribute('aria-controls', section.id);
    button.onclick = () => {
      active = section;
      update();
    };
    nav.append(button);
    return { button, section };
  });

  nav.append(document.getElementById('network-rs485-details')!);
  // The firmware controls hidden/disabled from PLC capabilities and the selected role.
  // Keep the original details element to suspend diagnostic polling outside its tab.
  let active = port;
  function update() {
    if (active.hidden) active = port;
    for (const { section, button } of entries) {
      button.hidden = section.hidden;
      button.setAttribute('aria-pressed', String(section === active));
      section.classList.toggle('rs485-off', active !== section);
    }
    form.classList.toggle('rs485-off', active === diagnostics);
    diagnostics.open = active === diagnostics;
  }
  const visibility = new MutationObserver(update);
  for (const { section } of entries)
    visibility.observe(section, { attributes: true, attributeFilter: ['hidden'] });
  update();
  const dispose = [
    ...form.querySelectorAll<HTMLElement>('.socket-grid'),
    ...diagnostics.querySelectorAll('table'),
  ].map((list) =>
    list instanceof HTMLTableElement
      ? paginate(list.tBodies[0], list.parentElement!, list.getAttribute('aria-label')!)
      : paginate(list, list, document.getElementById(list.id + '-title')!.textContent!),
  );
  window.addEventListener(
    'pagehide',
    () => {
      visibility.disconnect();
      for (const clean of dispose) clean();
    },
    { once: true },
  );
}
