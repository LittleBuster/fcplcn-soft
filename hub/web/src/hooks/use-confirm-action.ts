/**
 * @file use-confirm-action.ts
 * @brief Подтверждение действий с отменой устаревших запросов при смене контекста.
 */
import { useLayoutEffect, useRef } from 'preact/hooks';

declare global {
  interface Window {
    fcplcnConfirm?: (message: string, accept?: string, danger?: boolean) => Promise<boolean>;
  }
}

/** @brief Home keeps receiving state while the dialog is open. Discard a decision if its
 * target or permissions changed, or if the original panel was closed. */
export function useConfirmAction(...dependencies: unknown[]) {
  const pending = useRef<Promise<boolean> | null>(null);
  useLayoutEffect(
    () => () => {
      pending.current = null;
    },
    dependencies,
  );
  return async (message: string, accept: string, danger = false) => {
    if (!window.fcplcnConfirm) return window.confirm(message);
    if (pending.current) return false;
    const decision = window.fcplcnConfirm(message, accept, danger);
    pending.current = decision;
    try {
      return (await decision) && pending.current === decision;
    } finally {
      if (pending.current === decision) pending.current = null;
    }
  };
}
