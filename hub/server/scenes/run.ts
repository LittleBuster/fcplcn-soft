/**
 * @file run.ts
 * @brief Scene results, persisted run format and outcome reconciliation after a restart.
 */
import type { ActivityActor } from '../../shared/activity.js';
import {
  sceneControllerKinds,
  type SceneActionResult,
  type SceneControllerKind,
  type SceneRun,
} from '../../shared/types.js';
import type { RecordedSceneCommand } from './journal.js';
import { identifier, object, only, readable, text } from './validation.js';

// Up to 256 PLCs with 16 water zones each, plus security and configured actions.
const MAX_RESULTS = 320 + 256 * 16;
const runStates = ['running', 'completed', 'partial', 'failed', 'empty', 'interrupted'];
const resultStates = ['pending', 'applied', 'rejected', 'unknown', 'unavailable', 'skipped'];

/** @brief Validate the recorded initiator of a scene. */
function validActor(value: unknown): value is ActivityActor {
  return (
    object(value) &&
    only(value, ['source', 'name', 'id']) &&
    ['web', 'cloud', 'telegram', 'schedule', 'key', 'system'].includes(value.source as string) &&
    text(value.name, 256) &&
    (value.id === undefined || text(value.id, 256))
  );
}

/** @brief Summarize the result of the scene’s actions. */
export function resultStatus(run: SceneRun): SceneRun['status'] {
  const applied = run.results.filter((result) => result.status === 'applied').length;
  const failed =
    !!run.error ||
    run.results.some(
      (result) =>
        ['rejected', 'unknown', 'unavailable'].includes(result.status) ||
        (result.source === 'configured' && result.status === 'skipped'),
    );
  return failed ? (applied ? 'partial' : 'failed') : applied ? 'completed' : 'empty';
}

/** @brief Restore a run interrupted before all actions were confirmed. */
export function recoverRun(run: SceneRun, commands: RecordedSceneCommand[] = []): boolean {
  let changed = run.status === 'running';
  if (changed) {
    run.status = 'interrupted';
    run.completedAt = new Date().toISOString();
    run.error = 'Хаб перезапущен; старый сценарий не продолжается, проверьте фактические состояния';
  }
  for (const result of run.results) {
    if (result.status !== 'pending' && result.status !== 'unknown') continue;
    const command = commands.find((entry) =>
      result.commandId
        ? entry.id === result.commandId
        : entry.deviceId === result.deviceId &&
          entry.controller === result.controller &&
          entry.itemId === result.itemId &&
          entry.value === result.value,
    );
    if (command) {
      changed = true;
      result.commandId = command.id;
      result.status = command.status;
      result.error = command.error ? readable(command.error, 'PLC отклонил команду') : null;
    } else if (result.status === 'pending') {
      result.status = 'unknown';
      result.error = 'До перезапуска результат не был сохранён';
    }
  }
  return changed;
}

/** @brief Validate saved scene run data. */
export function decodeRun(value: unknown): SceneRun {
  if (
    !object(value) ||
    !only(value, [
      'id',
      'sceneId',
      'name',
      'trigger',
      'actor',
      'status',
      'startedAt',
      'completedAt',
      'results',
      'error',
    ]) ||
    !identifier(value.id) ||
    !identifier(value.sceneId) ||
    !text(value.name, 96) ||
    !(value.actor === undefined || validActor(value.actor)) ||
    !(value.trigger === undefined || value.trigger === 'manual' || value.trigger === 'schedule') ||
    !runStates.includes(value.status as string) ||
    !text(value.startedAt, 40) ||
    !Number.isFinite(Date.parse(value.startedAt)) ||
    !(
      value.completedAt === null ||
      (text(value.completedAt, 40) && Number.isFinite(Date.parse(value.completedAt)))
    ) ||
    !(value.error === undefined || value.error === null || text(value.error, 1024)) ||
    !Array.isArray(value.results) ||
    value.results.length > MAX_RESULTS
  )
    throw new Error('Повреждён журнал запусков');
  const results = value.results.map((result: unknown) => {
    if (
      !object(result) ||
      !only(result, [
        'id',
        'deviceId',
        'deviceName',
        'controller',
        'itemId',
        'itemName',
        'value',
        'source',
        'status',
        'error',
        'commandId',
      ]) ||
      !text(result.id, result.source === 'water' ? 160 : 128) ||
      !text(result.deviceId, 104) ||
      !text(result.deviceName, 128) ||
      !(result.source === 'water'
        ? result.controller === 'leaks' && (value.sceneId === 'home' || value.sceneId === 'away')
        : sceneControllerKinds.includes(result.controller as SceneControllerKind)) ||
      !identifier(result.itemId, 32) ||
      !text(result.itemName, 128) ||
      typeof result.value !== 'boolean' ||
      !['security', 'configured', 'water'].includes(result.source as string) ||
      !resultStates.includes(result.status as string) ||
      !(result.error === null || text(result.error, 512)) ||
      !(result.commandId === undefined || text(result.commandId, 64))
    )
      throw new Error('Повреждён результат действия');
    if (value.status !== 'running' && result.status === 'pending')
      throw new Error('Незавершённое действие в закрытом запуске');
    return structuredClone(result) as unknown as SceneActionResult;
  });
  return {
    id: value.id,
    sceneId: value.sceneId,
    name: value.name,
    trigger: (value.trigger as SceneRun['trigger']) ?? 'manual',
    ...(value.actor && { actor: value.actor }),
    status: value.status as SceneRun['status'],
    startedAt: value.startedAt,
    completedAt: value.completedAt as string | null,
    results,
    error: value.error as string | null | undefined,
  };
}
