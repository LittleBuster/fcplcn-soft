/**
 * @file plc-groups.ts
 * @brief Grouping controls for PLC configuration pages.
 */
/** Move intact controls into subpages so their listeners, drafts and polling stay attached. */
export function addGroups(
  root: HTMLElement,
  name: string,
  label: string,
  contents: [string, string, ...Element[]][],
) {
  const groups = document.createElement('nav');
  groups.className = 'plc-groups';
  groups.setAttribute('aria-label', label);
  const save = root.querySelector(':scope > .socket-save-bar, :scope > .form-actions');
  root.insertBefore(groups, save);
  const sections = contents.map(([id, title, ...cards]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = title;
    button.dataset[name + 'Group'] = id;
    groups.append(button);
    const section = document.createElement('section');
    section.className = name === 'system' ? 'system-group' : 'module-group';
    section.setAttribute('aria-label', title);
    section.id = 'desktop-' + name + '-' + id;
    button.setAttribute('aria-controls', section.id);
    section.append(...cards);
    root.insertBefore(section, save);
    button.addEventListener('click', () => {
      for (const entry of sections) {
        entry.section.hidden = entry.button !== button;
        entry.button.setAttribute('aria-pressed', String(entry.button === button));
      }
    });
    return { button, section };
  });
  sections[0].button.click();
  function reveal(target: EventTarget | null) {
    if (target instanceof Node)
      sections.find(({ section }) => section.contains(target))?.button.click();
  }
  root.addEventListener('fcplcn:show-field', (event) => reveal(event.target));
  // Bring the first invalid field into view before the browser tries to focus it.
  root.addEventListener(
    'invalid',
    (event) => {
      if (event.target !== root.querySelector('input:invalid, select:invalid')) return;
      reveal(event.target);
    },
    true,
  );
  return groups;
}
