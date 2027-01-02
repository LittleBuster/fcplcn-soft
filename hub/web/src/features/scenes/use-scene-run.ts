/**
 * @file use-scene-run.ts
 * @brief Ручной запуск и подтверждение сценария в панели хаба и на планшете.
 */
import { useState } from 'preact/hooks';
import { houseSecurityAction, sceneRequiresOwner } from '../../../../shared/scene-targets.js';
import type { SceneId } from '../../../../shared/types.js';
import { canConfigure, canControl, canManageSecurity } from '../../portal';
import type { ScenesPanelProps } from './types';
import { useRunNotice } from './use-run-notice';

/** @brief Проверяет ограничения перед запуском и отслеживает принятый запрос. */
export function useSceneRun({
  snapshot,
  unavailable,
  manualBusy,
  onRun,
  clearNoticeToken = 0,
}: Pick<
  ScenesPanelProps,
  'snapshot' | 'unavailable' | 'manualBusy' | 'onRun' | 'clearNoticeToken'
>) {
  const [starting, setStarting] = useState<SceneId | null>(null);
  const [error, setError] = useState('');
  const { current, visibleRunId, setVisibleRunId, setNoticeDetailsOpen, mounted } = useRunNotice(
    snapshot,
    clearNoticeToken,
    () => setError(''),
  );
  const storageError = snapshot.storageError || '';

  const busy = Boolean(starting || snapshot.activeRun);

  // Ошибка относится к прошлой записи. Новый запуск хаб отправит только после записи плана.
  const blocked = !canControl || busy || unavailable || manualBusy;

  /** @brief Указывает необходимое право запуска для сценариев с защищёнными действиями. */
  function restriction(id: string): string {
    const actions = snapshot.definitions.find((entry) => entry.id === id)?.actions ?? [];
    if (!canConfigure && sceneRequiresOwner(actions)) return 'Только для владельца дома';
    if (
      !canManageSecurity &&
      (houseSecurityAction(id) || actions.some(({ controller }) => controller === 'security'))
    )
      return 'Требуется доступ к охране';
    return '';
  }

  /** @brief Запускает один разрешённый сценарий и принимает результат только пока панель открыта. */
  async function run(id: SceneId) {
    if (blocked || restriction(id)) return;
    setStarting(id);
    setError('');
    setVisibleRunId(null);
    try {
      await onRun(id);
    } catch (error) {
      if (mounted.current)
        setError(error instanceof Error ? error.message : 'Не удалось запустить сценарий');
    } finally {
      if (mounted.current) setStarting(null);
    }
  }

  return {
    starting,
    error,
    setError,
    current,
    visibleRunId,
    setVisibleRunId,
    setNoticeDetailsOpen,
    mounted,
    storageError,
    busy,
    blocked,
    restriction,
    run,
  };
}
