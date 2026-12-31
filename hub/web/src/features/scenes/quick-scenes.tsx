/**
 * @file quick-scenes.tsx
 * @brief Три быстрых сценария на главной странице хаба.
 */
import type { ScenesSnapshot } from '../../../../shared/types.js';
import { Icon } from '../../icons';
import { canConfigure } from '../../portal';
import { resolveSceneAppearance } from './appearance';
import { scenes } from './labels';
import { SceneCard } from './scene-card';
import type { ScenesPanelModel } from './use-scenes-panel';

interface QuickScenesProps extends Pick<
  ScenesPanelModel,
  'starting' | 'blocked' | 'restriction' | 'run' | 'edit' | 'busy' | 'storageError'
> {
  snapshot: ScenesSnapshot;
}

/** @brief Отображает встроенные карточки без отдельного состояния и повторного запуска команд. */
export function QuickScenes({
  snapshot,
  starting,
  blocked,
  restriction,
  run,
  edit,
  busy,
  storageError,
}: QuickScenesProps) {
  return (
    <>
      <div class="section-heading">
        <h2 id="scenes-title">
          <Icon name="home" />
          Сценарии дома
        </h2>
        <span class="section-meta">Одно нажатие — несколько действий</span>
      </div>
      <div class="scene-cards">
        {scenes.map((scene) => {
          const definition = snapshot.definitions.find((entry) => entry.id === scene.id);
          const running = starting === scene.id || snapshot.activeRun?.sceneId === scene.id;
          const permission = restriction(scene.id);
          return (
            <SceneCard
              key={scene.id}
              id={scene.id}
              name={scene.name}
              caption={scene.caption}
              appearance={resolveSceneAppearance(definition ?? scene)}
              action={running ? 'Выполняем…' : permission || 'Запустить сценарий'}
              onAction={() => void run(scene.id)}
              disabled={blocked || !definition || Boolean(permission)}
              busy={running}
              onEdit={canConfigure && definition ? () => edit(definition) : undefined}
              editDisabled={busy || Boolean(storageError)}
            />
          );
        })}
      </div>
    </>
  );
}
