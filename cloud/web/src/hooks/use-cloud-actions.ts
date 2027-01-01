/**
 * @file use-cloud-actions.ts
 * @brief Единственное изменяющее действие дома и последующее чтение подтверждённых данных.
 */
import { useRef, useState } from 'preact/hooks';
import type { CloudAction, CloudLifetime, Notice } from '../app/types';
import { api } from '../api';
import { failure } from '../lib/presentation';

/** Ошибка остаётся видимой и передаётся форме; успешное действие перечитывает дом. */
export function useCloudActions(
  lifetime: CloudLifetime,
  refresh: () => Promise<void>,
  onNotice: (notice: Notice | null) => void,
) {
  const pending = useRef<number | null>(null);
  const [busyGeneration, setBusyGeneration] = useState<number | null>(null);

  const act: CloudAction = async <T>(
    path: string,
    body?: unknown,
    method?: string,
    success?: string,
  ) => {
    const generation = lifetime.generation.current;
    const current = () => lifetime.mounted.current && lifetime.generation.current === generation;
    if (pending.current === generation) return;
    pending.current = generation;
    setBusyGeneration(generation);
    onNotice(null);
    try {
      const result = await api<T>(path, body, method);
      if (!current()) return;
      await refresh();
      if (!current()) return;
      if (success) onNotice({ kind: 'success', text: success });
      return result;
    } catch (error) {
      if (!current()) return;
      onNotice({ kind: 'error', text: failure(error) });
      throw error;
    } finally {
      if (pending.current === generation) {
        pending.current = null;
        if (lifetime.mounted.current) setBusyGeneration(null);
      }
    }
  };

  return { busy: busyGeneration === lifetime.generation.current, act };
}
