/**
 * @file editor-appearance.tsx
 * @brief Цвет и иконка сценария с предварительным просмотром.
 */
import { sceneColors, sceneIcons } from '../../../../shared/scene-appearance.js';
import type { SceneAppearance } from '../../../../shared/scene-appearance.js';
import type { SceneSchedule } from '../../../../shared/types.js';
import { Icon } from '../../icons';
import { resolveSceneAppearance, sceneColorLabels, sceneIconLabels } from './appearance';

interface EditorAppearanceProps {
  sceneId: string;
  schedule: SceneSchedule;
  appearance: SceneAppearance;
  onChange: (value: SceneAppearance) => void;
  disabled: boolean;
}

/** @brief Позволяет выбрать оформление плитки сценария. */
export function EditorAppearance({
  sceneId,
  schedule,
  appearance,
  onChange,
  disabled,
}: EditorAppearanceProps) {
  const defaults = resolveSceneAppearance({ id: sceneId, schedule });
  const preview = resolveSceneAppearance({ id: sceneId, schedule, appearance });
  return (
    <section class="scene-appearance-editor" aria-labelledby="scene-appearance-title">
      <div class="scene-appearance-heading">
        <span class="scene-appearance-preview" data-scene-color={preview.color} aria-hidden="true">
          <Icon name={preview.icon} />
        </span>
        <div>
          <h3 id="scene-appearance-title">Внешний вид</h3>
          <p>
            {sceneColorLabels[preview.color]} · {sceneIconLabels[preview.icon]}
          </p>
        </div>
      </div>
      <fieldset class="scene-appearance-group" disabled={disabled}>
        <legend>Цвет</legend>
        <div class="scene-appearance-colors">
          {[undefined, ...sceneColors].map((color) => {
            const label = color ? sceneColorLabels[color] : 'По умолчанию';
            return (
              <label
                key={color ?? 'default'}
                class="scene-appearance-option"
                data-scene-color-option={color ?? 'default'}
                data-scene-color={color ?? defaults.color}
                title={label}
              >
                <input
                  type="radio"
                  name="scene-color"
                  aria-label={label}
                  checked={appearance.color === color}
                  onChange={() => onChange({ ...appearance, color })}
                />
                <span class="scene-color-swatch" aria-hidden="true">
                  {color ? null : <Icon name="refresh" />}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset class="scene-appearance-group" disabled={disabled}>
        <legend>Иконка</legend>
        <div class="scene-appearance-icons" data-scene-color={preview.color}>
          {[undefined, ...sceneIcons].map((icon) => {
            const label = icon ? sceneIconLabels[icon] : 'По умолчанию';
            return (
              <label
                key={icon ?? 'default'}
                class="scene-appearance-option"
                data-scene-icon-option={icon ?? 'default'}
                title={label}
              >
                <input
                  type="radio"
                  name="scene-icon"
                  aria-label={label}
                  checked={appearance.icon === icon}
                  onChange={() => onChange({ ...appearance, icon })}
                />
                <span class="scene-icon-choice" aria-hidden="true">
                  <Icon name={icon ?? defaults.icon} />
                  {label}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
