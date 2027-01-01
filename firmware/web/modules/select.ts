/**
 * @file select.ts
 * @brief Themed single-select menus for browsers that only offer an OS picker.
 */

/** @brief Keep the real form controls, including dynamically added controller fields. */
export function installSelectMenus() {
  if (CSS.supports('(appearance: base-select) and selector(select::picker(select))')) return;

  const menu = document.createElement('div');
  menu.className = 'select-menu';
  menu.id = 'select-menu';
  menu.setAttribute('role', 'listbox');
  menu.tabIndex = -1;
  let field: HTMLSelectElement | null = null;
  let rows: HTMLElement[] = [];
  let active = -1;
  let query = '';
  let typedAt = 0;
  const observer = new MutationObserver(refresh);

  /** @brief Ignore list boxes, multi-selects and controls in disabled fieldsets. */
  function single(target: EventTarget | null): target is HTMLSelectElement {
    return (
      target instanceof HTMLSelectElement &&
      !target.multiple &&
      target.size <= 1 &&
      !target.matches(':disabled')
    );
  }

  /** @brief Dismiss the menu without committing a highlighted option. */
  function close(restoreFocus = false) {
    if (!field) return;
    const select = field;
    field = null;
    observer.disconnect();
    menu.remove();
    menu.replaceChildren();
    rows = [];
    query = '';
    select.removeAttribute('aria-expanded');
    select.removeAttribute('aria-controls');
    if (restoreFocus) select.focus({ preventScroll: true });
  }

  /** @brief Scroll only the option list, keeping the underlying editor stationary. */
  function highlight(index: number) {
    rows[active]?.classList.remove('highlighted');
    active = index;
    const row = rows[index];
    if (!row) {
      menu.removeAttribute('aria-activedescendant');
      return;
    }
    row.classList.add('highlighted');
    menu.setAttribute('aria-activedescendant', row.id);
    if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight;
  }

  /** @brief Find the next available item, skipping occupied ports and disabled groups. */
  function available(from: number, direction: number) {
    while (rows[from]?.getAttribute('aria-disabled') === 'true') from += direction;
    return rows[from] ? from : -1;
  }

  /** @brief Rebuild the open list when live data changes the available bindings. */
  function refresh() {
    if (!field || !single(field) || !field.getClientRects().length) return close();
    const rect = field.getBoundingClientRect();
    const above = rect.top - 12;
    const below = window.innerHeight - rect.bottom - 12;
    const up = below < 240 && above > below;
    menu.style.width = Math.min(rect.width, window.innerWidth - 16) + 'px';
    menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - rect.width - 8)) + 'px';
    menu.style.maxHeight = Math.min(360, Math.max(0, up ? above : below)) + 'px';
    menu.style.top = up ? 'auto' : rect.bottom + 4 + 'px';
    menu.style.bottom = up ? window.innerHeight - rect.top + 4 + 'px' : 'auto';

    menu.replaceChildren();
    let group: HTMLOptGroupElement | null = null;
    rows = Array.from(field.options, (option, index) => {
      const owner = option.closest('optgroup');
      if (owner && owner !== group) {
        const title = document.createElement('div');
        title.className = 'select-group';
        title.textContent = owner.label;
        menu.append(title);
      }
      group = owner;
      const row = document.createElement('div');
      row.id = 'select-option-' + index;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(option.selected));
      row.setAttribute(
        'aria-disabled',
        String(option.matches(':disabled') || option.hidden || !!owner?.hidden),
      );
      row.hidden = option.hidden || !!owner?.hidden;
      row.textContent = option.label;
      menu.append(row);
      return row;
    });
    const index = field.selectedIndex;
    highlight(index >= 0 && available(index, 1) === index ? index : available(0, 1));
  }

  /** @brief Open one list in the same modal as its field, outside any scrolling card. */
  function open(select: HTMLSelectElement) {
    close();
    field = select;
    select.setAttribute('aria-controls', menu.id);
    select.setAttribute('aria-expanded', 'true');
    menu.setAttribute(
      'aria-label',
      select.getAttribute('aria-label') || select.labels?.[0]?.textContent?.trim() || 'Выбор',
    );
    (select.closest('dialog[open]') || document.body).append(menu);
    refresh();
    if (!field) return;
    observer.observe(select, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden', 'label', 'selected'],
    });
    menu.focus({ preventScroll: true });
  }

  /** @brief Recheck the live option and dispatch the same events as a native selection. */
  function choose(index: number) {
    const select = field;
    const option = select?.options[index];
    if (
      !select ||
      !option ||
      !single(select) ||
      !select.isConnected ||
      option.matches(':disabled') ||
      rows[index]?.getAttribute('aria-disabled') !== 'false'
    )
      return;
    close(true);
    if (select.selectedIndex === index) return;
    select.selectedIndex = index;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  document.addEventListener('mousedown', (event) => {
    if (event.button === 0 && single(event.target)) event.preventDefault();
  });
  document.addEventListener('click', (event) => {
    if (single(event.target)) {
      event.preventDefault();
      open(event.target);
    }
  });
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (field && !menu.contains(event.target as Node)) close();
    },
    true,
  );
  menu.addEventListener('click', (event) => choose(rows.indexOf(event.target as HTMLElement)));
  menu.addEventListener('focusout', () => close());
  window.addEventListener('resize', () => close());
  document.addEventListener(
    'scroll',
    (event) => {
      if (field && event.target !== menu) close();
    },
    true,
  );
  document.addEventListener('keydown', (event) => {
    if (single(event.target) && [' ', 'Enter', 'F4', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      open(event.target);
      return;
    }
    if (!field || event.target !== menu) return;
    if (event.key === 'Tab') return close(true);
    event.preventDefault();
    if (event.key === 'Escape') return close(true);
    if (event.key === 'Enter' || event.key === ' ') return choose(active);
    let next = -1;
    if (event.key === 'Home') next = available(0, 1);
    else if (event.key === 'End') next = available(rows.length - 1, -1);
    else if (event.key === 'ArrowDown') next = available(active + 1, 1);
    else if (event.key === 'ArrowUp') next = available(active - 1, -1);
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      query = (event.timeStamp - typedAt < 700 ? query : '') + event.key.toLowerCase();
      typedAt = event.timeStamp;
      next = rows.findIndex(
        (row) =>
          row.getAttribute('aria-disabled') === 'false' &&
          row.textContent?.toLowerCase().startsWith(query),
      );
    }
    if (next >= 0) highlight(next);
  });
}
