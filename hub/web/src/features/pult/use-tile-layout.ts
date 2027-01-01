/**
 * @file use-tile-layout.ts
 * @brief Загрузка и сохранение порядка плиток с контролем ревизии.
 */
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from '../../api';
import type { Notice } from '../../app/types';
import { getTileLayout, saveTileLayout, type TileLayout } from './layout-api';

/**
 * @brief Синхронизирует порядок всех плиток дома с ревизией серверной раскладки.
 * One revision belongs to the whole dashboard, including channels outside the current filter.
 */
export function useTileLayout(onNotice: (notice: Notice) => void) {
  const [layout, setLayout] = useState<TileLayout | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const pending = useRef(false);

  const refresh = useCallback(async () => {
    if (pending.current || document.hidden) return;
    const seq = ++request.current;
    try {
      const current = await getTileLayout();
      if (request.current !== seq) return;
      setLayout(current);
      setError('');
    } catch (reason) {
      if (request.current !== seq) return;
      setError(
        reason instanceof ApiError && reason.status === 404
          ? 'Обновите сервер, чтобы сохранять порядок плиток.'
          : 'Не удалось получить раскладку. Повторите перенос после обновления.',
      );
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const button = document.querySelector('.pult-refresh');
    button?.addEventListener('click', refresh);
    return () => {
      request.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      button?.removeEventListener('click', refresh);
    };
  }, [refresh]);

  /** @brief Отправляет перестановку и проверяет результат при потере подтверждения. */
  function save(order: string[]) {
    if (pending.current) return false;
    if (!layout || error) {
      onNotice({ tone: 'warning', text: error || 'Раскладка загружается. Повторите перенос.' });
      if (error) void refresh();
      return false;
    }
    const seq = ++request.current;
    const next = { order, revision: layout.revision };
    pending.current = true;
    setSaving(true);
    setLayout(next);
    saveTileLayout(next).then(
      (saved) => {
        if (request.current !== seq) return;
        pending.current = false;
        setSaving(false);
        setLayout(saved);
      },
      (reason: unknown) => {
        if (request.current !== seq) return;
        pending.current = false;
        setSaving(false);
        setLayout(layout);
        onNotice({
          tone: 'warning',
          text:
            reason instanceof ApiError && reason.status === 409
              ? 'Порядок уже изменили на другом устройстве. Загружаем раскладку. Повторите перенос.'
              : 'Сервер не подтвердил сохранение. Проверяем порядок плиток.',
        });
        // Read back after an ambiguous response, never blindly resend a stale edit.
        void refresh();
      },
    );
    return true;
  }
  return { order: layout?.order ?? [], ready: Boolean(layout) && !error, saving, save };
}
