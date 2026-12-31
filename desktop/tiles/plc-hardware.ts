/**
 * @file plc-hardware.ts
 * @brief Paginated hardware inventory and diagnostics.
 */
/** Desktop navigation for the live firmware hardware cards. Keep their listeners and IDs intact. */
import { h, render } from 'preact';
import { Pager } from './pager';
import './plc-hardware.css';

const groups = [
  ['relays', 'Реле', 'relays'],
  ['inputs', 'Входы', 'inputs'],
  ['i2c', 'Шины I²C', 'i2c'],
  ['rtc', 'Часы'],
  ['flash', 'Флеш'],
  ['memory', 'ОЗУ'],
  ['fram', 'Хранилище'],
  ['peripherals', 'Периферия', 'peripherals'],
  ['sensors', 'Датчики', 'sensors'],
  ['leds', 'LED', 'leds'],
  ['pins', 'Карта GPIO', 'pin-map'],
] as const;

/** Measure whole rows. Relays, physical pins and expansion modules have different heights. */
function rowPages(items: HTMLElement[], bottom: number) {
  items.forEach((item) => item.classList.remove('hardware-off-page'));
  const boxes = items.map((item) => item.getBoundingClientRect());
  const starts = [0];
  if (!boxes.some((box) => box.bottom > bottom)) return starts;
  const available = bottom - boxes[0].top - 48; // controls plus gap
  let row = 0;
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i].top !== boxes[row].top) row = i;
    const start = starts[starts.length - 1];
    if (row !== start && boxes[i].bottom - boxes[start].top > available) starts.push(row);
  }
  return starts;
}

/** @brief Bind the hardware diagnostics page. */
export function setupHardware() {
  const panel = document.getElementById('panel-hardware')!;
  const nav = document.createElement('nav');
  nav.className = 'plc-groups hardware-tabs';
  nav.setAttribute('aria-label', 'Разделы оборудования');
  const area = document.createElement('div');
  area.className = 'hardware-area';
  const paging = document.createElement('div');
  paging.className = 'hardware-paging';
  panel.querySelector('.hardware-heading')!.prepend(nav);
  panel.append(area, paging);

  const entries = groups.map(([id, label, list]) => {
    const section = document.getElementById('hardware-' + id + '-title')!.closest('section')!;
    const container = list ? document.getElementById('hardware-' + list) : null;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.hardwareGroup = id;
    button.textContent = label;
    section.id ||= 'desktop-hardware-' + id;
    button.setAttribute('aria-controls', section.id);
    nav.append(button);
    area.append(section);
    button.onclick = () => {
      active = entry;
      area.scrollTop = 0;
      update();
    };
    const entry = { label, button, section, container, page: 0 };
    return entry;
  });
  let active = entries[0];
  // Firmware may hide channels and non-existent storage as the board profile becomes known.
  function update() {
    if (panel.hidden || !area.clientHeight) return;
    if (active.section.hidden) active = entries.find((entry) => !entry.section.hidden)!;
    for (const entry of entries) {
      entry.button.hidden = entry.section.hidden;
      entry.section.classList.toggle('hardware-inactive', entry !== active);
      entry.button.setAttribute('aria-pressed', String(entry === active));
    }
    const items = Array.from(active.container?.children || []) as HTMLElement[];
    const bottom = paging.getBoundingClientRect().bottom - 18;
    const starts = rowPages(items, bottom);
    const page = (active.page = Math.min(active.page, starts.length - 1));
    const end = starts[page + 1] ?? items.length;
    items.forEach((item, i) =>
      item.classList.toggle('hardware-off-page', i < starts[page] || i >= end),
    );
    render(
      starts.length > 1
        ? h(Pager, {
            surface: panel,
            label: active.label,
            page,
            pages: starts.length,
            onTurn(next) {
              if (next < 0 || next >= starts.length) return;
              active.page = next;
              area.scrollTop = 0;
              update();
            },
          })
        : null,
      paging,
    );
  }

  const size = new ResizeObserver(update);
  size.observe(area);
  const changes = new MutationObserver(update);
  const visibility = { attributes: true, attributeFilter: ['hidden'] };
  changes.observe(panel, visibility);
  for (const { section, container } of entries) {
    changes.observe(section, visibility);
    if (container) changes.observe(container, { childList: true });
  }
  window.addEventListener(
    'pagehide',
    () => {
      size.disconnect();
      changes.disconnect();
      render(null, paging);
    },
    { once: true },
  );
}
