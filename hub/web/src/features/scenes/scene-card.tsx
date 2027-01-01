/**
 * @file scene-card.tsx
 * @brief Карточка запуска сценария или переключения его расписания.
 */
import type { SceneAppearance } from '../../../../shared/scene-appearance.js';
import { Icon } from '../../icons';

interface SceneCardProps {
  id: string;
  name: string;
  caption?: string;
  appearance: Required<SceneAppearance>;
  action: string;
  onAction: () => void;
  disabled: boolean;
  busy?: boolean;
  pult?: boolean;
  scheduleEnabled?: boolean;
  onEdit?: () => void;
  editDisabled?: boolean;
}

/** @brief Показывает параметры сценария и доступные команды запуска. */
export function SceneCard({
  id,
  name,
  caption,
  appearance,
  action,
  onAction,
  disabled,
  busy,
  pult,
  scheduleEnabled,
  onEdit,
  editDisabled,
}: SceneCardProps) {
  const scheduled = scheduleEnabled !== undefined;
  const running = busy && !scheduled;
  return (
    <article
      class={`scene-card scene-appearance${running ? ' scene-running' : ''}`}
      data-scene-id={pult ? undefined : id}
      data-scene-color={appearance.color}
      data-scene-icon={appearance.icon}
    >
      <button
        class="scene-run-button"
        type="button"
        data-scene-run={pult ? undefined : id}
        data-pult-scene={pult ? id : undefined}
        onClick={onAction}
        disabled={disabled}
        aria-busy={busy}
        aria-pressed={scheduleEnabled}
      >
        <span class="scene-art">
          <Icon name={appearance.icon} />
        </span>
        <span class="scene-card-copy">
          <strong>{name}</strong>
          {caption && <span>{caption}</span>}
          <span class="scene-start-label" aria-live="polite">
            {action}
            {scheduled ? (
              <span class="pult-scene-switch" aria-hidden="true" />
            ) : (
              <Icon name={running ? 'refresh' : 'arrow'} />
            )}
          </span>
        </span>
      </button>
      {onEdit && (
        <button
          class="scene-settings-button"
          type="button"
          data-scene-settings={pult ? undefined : id}
          data-pult-scene-edit={pult ? id : undefined}
          onClick={onEdit}
          disabled={editDisabled}
          aria-label={`Настроить сценарий ${name}`}
          title={`Настроить ${name}`}
        >
          <Icon name="settings" />
        </button>
      )}
    </article>
  );
}
