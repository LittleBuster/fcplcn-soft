/**
 * @file illustration-picker.tsx
 * @brief Выбор иллюстрации PLC с отдельным черновиком и явным сохранением.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import {
  deviceIllustrations,
  DEFAULT_DEVICE_ILLUSTRATION,
  isDeviceIllustrationId,
  type DeviceIllustrationId,
} from '../../shared/device-art.js';
import { DeviceArt } from './device-art';
import { usePortalViewport } from './hooks/use-portal-viewport';
import { Icon } from './icons';
import './illustration-picker.css';

const groups = [...new Set(deviceIllustrations.map((entry) => entry.group))];

/**
 * @brief Хранит выбор отдельно от телеметрии и применяет его через API метаданных только по сохранению.
 */
export function IllustrationPicker({
  value,
  boardId,
  onSave,
  onClose,
}: {
  value: DeviceIllustrationId | undefined;
  boardId: string;
  onSave: (value: DeviceIllustrationId) => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const { top, bottom } = usePortalViewport(true);
  const initial = isDeviceIllustrationId(value) ? value : DEFAULT_DEVICE_ILLUSTRATION;
  const [selected, setSelected] = useState<DeviceIllustrationId>(initial);
  const [group, setGroup] = useState('Все');
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const chosen = deviceIllustrations.find((entry) => entry.id === selected)!;
  const entries = deviceIllustrations.filter(
    (entry) =>
      (group === 'Все' || entry.group === group) &&
      `${entry.label} ${entry.group}`
        .toLocaleLowerCase('ru-RU')
        .includes(query.trim().toLocaleLowerCase('ru-RU')),
  );

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      class="illustration-picker"
      data-illustration-picker
      aria-labelledby={title}
      style={{
        insetBlockStart: `${top}px`,
        insetBlockEnd: `${bottom}px`,
        maxHeight: `max(0px, calc(100% - ${top + bottom + 24}px))`,
      }}
      onClose={onClose}
      onCancel={(event) => {
        if (saving) event.preventDefault();
      }}
    >
      <header class="illustration-heading">
        <h2 id={title}>Картинка контроллера</h2>
        <button
          type="button"
          class="button secondary small"
          disabled={saving}
          onClick={() => dialog.current?.close()}
        >
          Закрыть
        </button>
      </header>
      <div class="illustration-content">
        <div class="illustration-summary">
          <p>Выберите, какой частью дома управляет этот PLC.</p>
          <div class="illustration-preview" aria-live="polite">
            <DeviceArt id={selected} boardId={boardId} />
            <strong>{chosen.label}</strong>
          </div>
        </div>
        <div class="illustration-toolbar">
          <div class="illustration-groups" role="group" aria-label="Категории картинок">
            {['Все', ...groups].map((name) => (
              <button
                type="button"
                key={name}
                aria-pressed={group === name}
                disabled={saving}
                onClick={() => setGroup(name)}
              >
                {name}
              </button>
            ))}
          </div>
          <label class="illustration-search">
            <Icon name="search" />
            <input
              type="search"
              aria-label="Найти картинку"
              value={query}
              placeholder="Гараж, кухня, полив…"
              disabled={saving}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
        </div>
        <div class="illustration-options" role="group" aria-label="Картинки контроллера">
          {entries.map((entry) => (
            <button
              type="button"
              key={entry.id}
              class="illustration-choice"
              data-illustration-option={entry.id}
              aria-pressed={selected === entry.id}
              aria-label={entry.label}
              disabled={saving}
              onClick={() => setSelected(entry.id)}
            >
              <DeviceArt id={entry.id} boardId={boardId} />
              <span>{entry.label}</span>
              {selected === entry.id ? (
                <Icon name="check" className="illustration-selected" />
              ) : null}
            </button>
          ))}
        </div>
        {!entries.length ? (
          <p class="illustration-empty">Картинки не найдены. Измените запрос или категорию.</p>
        ) : null}
      </div>
      <footer class="illustration-actions">
        {error ? (
          <p class="inline-error illustration-save-error" role="alert">
            {error}
          </p>
        ) : null}
        <span>Картинка будет одинаковой в хабе и облаке.</span>
        <button
          type="button"
          class="button secondary"
          disabled={saving}
          onClick={() => dialog.current?.close()}
        >
          Отмена
        </button>
        <button
          type="button"
          class="button"
          disabled={saving || selected === initial}
          onClick={async () => {
            if (saving) return;
            setSaving(true);
            setError('');
            try {
              await onSave(selected);
              dialog.current?.close();
            } catch (failure) {
              setError(
                failure instanceof Error ? failure.message : 'Не удалось сохранить картинку',
              );
              setSaving(false);
            }
          }}
        >
          {saving ? 'Сохраняем…' : 'Сохранить картинку'}
        </button>
      </footer>
    </dialog>
  );
}
