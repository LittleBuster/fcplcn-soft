/**
 * @file editor-overview.tsx
 * @brief Название сценария, штатное действие дома и предупреждение о конфликте ревизий.
 */
import { Icon } from '../../icons';
import { EditorAppearance } from './editor-appearance';
import { fixedSceneActions } from './editor-options';
import type { SceneEditorProps } from './types';
import type { SceneEditorModel } from './use-scene-editor';

type EditorOverviewProps = Pick<
  SceneEditorProps,
  'definition' | 'devices' | 'latestRevision' | 'disabled' | 'onClose'
> &
  Pick<
    SceneEditorModel,
    | 'isNew'
    | 'builtin'
    | 'actions'
    | 'name'
    | 'setName'
    | 'description'
    | 'setDescription'
    | 'appearance'
    | 'setAppearance'
    | 'schedule'
    | 'saving'
  >;

/** @brief Сохраняет пользовательские поля и отдельно показывает защищённую часть встроенного сценария. */
export function EditorOverview({
  definition,
  devices,
  latestRevision,
  disabled,
  onClose,
  isNew,
  builtin,
  actions,
  name,
  setName,
  description,
  setDescription,
  appearance,
  setAppearance,
  schedule,
  saving,
}: EditorOverviewProps) {
  const fixed = fixedSceneActions(definition.id, devices);
  return (
    <>
      <div class="scene-editor-heading">
        <div>
          <p class="eyebrow">{isNew ? 'Новый сценарий' : 'Настройки сценария'}</p>
          <h2 id="scene-editor-title">{isNew ? 'Свой сценарий' : definition.name}</h2>
        </div>
        <button
          type="button"
          class="scene-close"
          onClick={onClose}
          disabled={saving}
          aria-label="Закрыть настройки сценария"
        >
          ×
        </button>
      </div>
      {!builtin ? (
        <div class="scene-name-fields">
          <label>
            Название
            <input
              data-scene-name
              value={name}
              maxLength={64}
              onInput={(event) => setName(event.currentTarget.value)}
              required
              disabled={saving || disabled}
              placeholder="Например, Вечер дома"
            />
          </label>
          <label>
            Описание
            <textarea
              data-scene-description
              value={description}
              maxLength={256}
              onInput={(event) => setDescription(event.currentTarget.value)}
              disabled={saving || disabled}
              placeholder="Что подготовить одним нажатием"
              rows={2}
            />
          </label>
        </div>
      ) : null}
      {fixed.length ? (
        <section class="scene-editor-section scene-fixed-actions">
          <h3>
            Встроенные действия <span>{fixed.length}</span>
          </h3>
          {fixed.map(({ kind, title, hint }) => (
            <div class="scene-fixed-action" key={kind} data-scene-fixed={kind}>
              <Icon name={kind === 'security' ? 'shield' : 'leak'} />
              <div>
                <strong>{title}</strong>
                <p>{hint}</p>
              </div>
            </div>
          ))}
        </section>
      ) : null}
      <EditorAppearance
        sceneId={definition.id}
        schedule={schedule}
        appearance={appearance}
        onChange={setAppearance}
        disabled={saving || disabled}
      />
      <div class="scene-editor-section">
        <h3>
          {fixed.length ? 'Дополнительные действия' : 'Действия'}
          <span>{actions.length} / 64</span>
        </h3>
        <p>
          {fixed.length
            ? 'Выполняются в указанном порядке. Например, можно включить свет при возвращении и выключить розетки при уходе.'
            : 'Выполняются последовательно в указанном порядке.'}
        </p>
      </div>
      {!isNew && latestRevision !== definition.revision ? (
        <p class="notice warning">
          Сценарий изменился в другой сессии. Ваши правки сохранены в форме. Закройте и откройте
          настройки, чтобы загрузить актуальную версию.
        </p>
      ) : null}
    </>
  );
}
