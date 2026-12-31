/**
 * @file history.tsx
 * @brief Свёрнутый журнал последних запусков сценариев.
 */
import type { SceneRun } from '../../../../shared/types.js';
import { activityActorLabel, activityDateTime } from '../activity/labels';
import { runLabel } from './labels';
import { RunResult } from './run-result';

/** @brief Отображает историю отдельно от текущего уведомления. */
export function SceneHistory({ runs }: { runs: SceneRun[] }) {
  return (
    <details class="scene-history" data-scene-run-history data-scene-history>
      <summary>История запусков · {runs.length}</summary>
      {runs.slice(0, 20).map((run) => (
        <details class="scene-history-run" key={run.id}>
          <summary>
            {run.name} · {runLabel(run)} ·{' '}
            <time dateTime={run.startedAt}>{activityDateTime(run.startedAt)}</time> ·{' '}
            {activityActorLabel(run.actor, run.trigger === 'schedule' ? 'Расписание' : undefined)}
          </summary>
          <RunResult run={run} />
        </details>
      ))}
    </details>
  );
}
