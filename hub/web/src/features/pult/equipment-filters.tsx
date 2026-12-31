/**
 * @file equipment-filters.tsx
 * @brief Выбор категории оборудования для пульта.
 */
import { useId, useRef, useState } from 'preact/hooks';
import { Icon } from '../../icons';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { pultIcons, pultKinds, pultLabels, type PultFilter, type PultKind } from './model';

const filters: readonly PultFilter[] = ['all', ...pultKinds];

/** @brief Показывает доступные категории и количество устройств каждого типа. */
export function PultEquipmentFilters({
  entries,
  filter,
  onSelect,
}: {
  entries: readonly { kind: PultKind }[];
  filter: PultFilter;
  onSelect: (filter: PultFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const strip = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  useHistoryDialog(dialog, open);

  const counts = new Map<PultKind, number>();
  for (const { kind } of entries) counts.set(kind, (counts.get(kind) ?? 0) + 1);

  /** @brief Применяет выбранную категорию к сетке оборудования. */
  function chooseCategory(kind: PultFilter) {
    onSelect(kind);
    dialog.current?.close();
    strip.current
      ?.querySelector(`[data-pult-filter="${kind}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  return (
    <div class="pult-equipment-filters">
      <nav ref={strip} class="pult-filters pult-filter-strip" aria-label="Оборудование пульта">
        {filters.map((kind) => (
          <button
            key={kind}
            type="button"
            class={filter === kind ? 'active' : ''}
            aria-pressed={filter === kind}
            data-pult-filter={kind}
            onClick={() => onSelect(kind)}
          >
            <Icon name={kind === 'leaks' ? 'droplet' : pultIcons[kind]} />
            {pultLabels[kind]}
            {filter === kind && (
              <span aria-hidden="true">
                {kind === 'all' ? entries.length : (counts.get(kind) ?? 0)}
              </span>
            )}
          </button>
        ))}
      </nav>
      <button
        ref={trigger}
        type="button"
        class="button secondary pult-category-trigger"
        aria-label="Все категории оборудования"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Все категории оборудования"
        onClick={() => setOpen(true)}
      >
        <Icon name="filter" />
      </button>
      {open && (
        <dialog
          ref={dialog}
          class="pult-summary-dialog pult-category-dialog"
          aria-labelledby={title}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        >
          <header class="pult-summary-dialog-header">
            <h2 id={title}>Категории оборудования</h2>
            <button
              type="button"
              class="button secondary small"
              onClick={() => dialog.current?.close()}
            >
              Закрыть
            </button>
          </header>
          <div class="pult-filters pult-category-list">
            {filters.map((kind) => (
              <button
                key={kind}
                type="button"
                class={filter === kind ? 'active' : ''}
                aria-pressed={filter === kind}
                onClick={() => chooseCategory(kind)}
              >
                <Icon name={pultIcons[kind]} />
                {pultLabels[kind]}
                <span>{kind === 'all' ? entries.length : (counts.get(kind) ?? 0)}</span>
              </button>
            ))}
          </div>
        </dialog>
      )}
    </div>
  );
}
