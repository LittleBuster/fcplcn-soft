/**
 * @file scenes.tsx
 * @brief Планшетные плитки для немедленного запуска и переключения расписаний.
 */
import { useState } from 'preact/hooks';
import type { DeviceView, SceneDefinition, ScenesSnapshot } from '../../../../shared/types.js';
import { ActionNotice } from '../../app/notices';
import { Icon } from '../../icons';
import { canConfigure } from '../../portal';
import { resolveSceneAppearance } from '../scenes/appearance';
import { SceneEditor } from '../scenes/editor';
import { weekdays } from '../scenes/editor-options';
import { runLabel, scenes } from '../scenes/labels';
import { RunResult } from '../scenes/run-result';
import { SceneCard } from '../scenes/scene-card';
import type { SceneEditorProps, SceneGroup } from '../scenes/types';
import { useSceneRun } from '../scenes/use-scene-run';
import './scenes.css';

export interface PultSceneActions extends Pick<SceneEditorProps, 'onSaved' | 'onDeleted'> {
  onRun: (id: string) => Promise<void>;
  onSchedule: (scene: SceneDefinition, enabled: boolean) => Promise<void>;
}

interface PultScenesProps extends PultSceneActions {
  group: SceneGroup;
  onSelectGroup: (group: SceneGroup) => void;
  snapshot: ScenesSnapshot;
  devices: DeviceView[];
  connected: boolean;
  hubAvailable: boolean;
  manualBusy: boolean;
}

const filters = [
  { group: 'instant', label: 'Мгновенные', icon: 'power' },
  { group: 'scheduled', label: 'По расписанию', icon: 'clock' },
] as const;

/** @brief У каждой плитки свой ожидающий запрос. Подсветку определяет подтверждённый снимок. */
function ScheduleTile({
  scene,
  disabled,
  onSchedule,
  onError,
  onEdit,
}: {
  scene: SceneDefinition;
  disabled: boolean;
  onSchedule: PultSceneActions['onSchedule'];
  onError: (message: string) => void;
  onEdit?: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const schedule = scene.schedule;
  if (!schedule?.enabled) return null;
  const enabled = !schedule.paused;
  const days =
    schedule.days.length === 7
      ? 'Ежедневно'
      : schedule.days.map((day) => weekdays[day - 1]).join(', ');
  /** @brief Меняет состояние расписания выбранного сценария. */
  async function toggle() {
    if (disabled || saving) return;
    setSaving(true);
    onError('');
    try {
      await onSchedule(scene, !enabled);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Не удалось изменить расписание.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SceneCard
      pult
      id={scene.id}
      name={scene.name}
      caption={`${days} · ${schedule.time} · ${schedule.timeZone}`}
      appearance={resolveSceneAppearance(scene)}
      action={saving ? 'Сохраняем…' : enabled ? 'Расписание включено' : 'Расписание выключено'}
      scheduleEnabled={enabled}
      busy={saving}
      disabled={disabled || saving}
      onAction={() => void toggle()}
      onEdit={onEdit}
      editDisabled={disabled || saving}
    />
  );
}

/** @brief Выводит сценарии с действиями запуска и управления расписанием. */
export function PultScenes({
  group,
  onSelectGroup,
  snapshot,
  devices,
  connected,
  hubAvailable,
  manualBusy,
  onRun,
  onSchedule,
  onSaved,
  onDeleted,
}: PultScenesProps) {
  const [editing, setEditing] = useState<SceneDefinition | null>(null);
  const runner = useSceneRun({ snapshot, unavailable: !connected, manualBusy, onRun });
  const groups = {
    instant: snapshot.definitions.filter((entry) => !entry.schedule?.enabled),
    scheduled: snapshot.definitions.filter((entry) => entry.schedule?.enabled),
  };
  const visible = groups[group];
  const current = runner.current;
  const automationResult =
    current &&
    current.id === runner.visibleRunId &&
    current.results.some(({ controller }) => controller === 'leaks' || controller === 'heating')
      ? current
      : null;
  const configBlocked =
    !canConfigure || !hubAvailable || runner.busy || manualBusy || Boolean(runner.storageError);
  return (
    <>
      <div class="pult-section-heading">
        <h2>Сценарии дома</h2>
      </div>
      <nav class="pult-filters" aria-label="Виды сценариев пульта">
        {filters.map((filter) => (
          <button
            type="button"
            key={filter.group}
            id={`pult-scene-filter-${filter.group}`}
            class={group === filter.group ? 'active' : ''}
            aria-pressed={group === filter.group}
            data-pult-scene-filter={filter.group}
            onClick={() => onSelectGroup(filter.group)}
          >
            <Icon name={filter.icon} />
            {filter.label}
            <span>{groups[filter.group].length}</span>
          </button>
        ))}
      </nav>
      <section data-pult-scene-group={group} aria-labelledby={`pult-scene-filter-${group}`}>
        {visible.length ? (
          <div class="scene-cards pult-scene-grid">
            {visible.map((scene) => {
              const edit = canConfigure ? () => setEditing(scene) : undefined;
              if (group === 'scheduled')
                return (
                  <ScheduleTile
                    key={scene.id}
                    scene={scene}
                    disabled={configBlocked}
                    onSchedule={onSchedule}
                    onError={runner.setError}
                    onEdit={edit}
                  />
                );
              const builtin = scenes.find((entry) => entry.id === scene.id);
              const running =
                runner.starting === scene.id || snapshot.activeRun?.sceneId === scene.id;
              const permission = runner.restriction(scene.id);
              const result =
                runner.current?.sceneId === scene.id && runner.current.id === runner.visibleRunId
                  ? runner.current
                  : null;
              return (
                <SceneCard
                  key={scene.id}
                  pult
                  id={scene.id}
                  name={scene.name}
                  caption={builtin?.caption || scene.description}
                  appearance={resolveSceneAppearance(scene)}
                  action={
                    running
                      ? 'Выполняется…'
                      : result
                        ? runLabel(result)
                        : permission || 'Запустить сценарий'
                  }
                  busy={running}
                  disabled={runner.blocked || Boolean(permission)}
                  onAction={() => void runner.run(scene.id)}
                  onEdit={edit}
                  editDisabled={configBlocked}
                />
              );
            })}
          </div>
        ) : (
          <p class="pult-scenes-empty">
            {group === 'scheduled'
              ? 'Расписаний пока нет. Дни и время можно задать в разделе «Сценарии» панели хаба.'
              : 'Мгновенных сценариев пока нет.'}
          </p>
        )}
      </section>
      {automationResult && (
        <div data-scene-current role={automationResult.status === 'failed' ? 'alert' : 'status'}>
          <RunResult
            key={automationResult.id}
            run={automationResult}
            collapsible
            onDismiss={() => runner.setVisibleRunId(null)}
            onDetailsChange={runner.setNoticeDetailsOpen}
          />
        </div>
      )}
      {runner.storageError || snapshot.scheduler?.error ? (
        <p class="notice error" role="alert">
          {runner.storageError || snapshot.scheduler?.error}
        </p>
      ) : null}
      <ActionNotice
        notice={runner.error ? { tone: 'error', text: runner.error } : null}
        onDismiss={() => runner.setError('')}
      />
      {canConfigure && editing && (
        <SceneEditor
          key={editing.id}
          definition={editing}
          devices={devices}
          latestRevision={
            snapshot.definitions.find(({ id }) => id === editing.id)?.revision ?? editing.revision
          }
          disabled={configBlocked}
          onClose={() => setEditing(null)}
          onSaved={(definition) => {
            onSaved(definition);
            const nextGroup = definition.schedule?.enabled ? 'scheduled' : 'instant';
            if (nextGroup !== group) onSelectGroup(nextGroup);
            setEditing(null);
          }}
          onDeleted={(id) => {
            onDeleted(id);
            setEditing(null);
          }}
        />
      )}
    </>
  );
}
