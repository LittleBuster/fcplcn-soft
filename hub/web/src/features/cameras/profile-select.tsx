/**
 * @file profile-select.tsx
 * @brief Выбор канала камеры для снимков и прямого эфира.
 */
import { useEffect, useState } from 'preact/hooks';
import type { CameraPlaybackProfiles } from '../../../../shared/cameras.js';
import { api, ApiError } from '../../api';

/** @brief Предлагает доступные каналы камеры для снимков и трансляции. */
export function CameraProfileSelect({
  id,
  channel,
  busy = false,
  onChange,
}: {
  id: string;
  channel?: string;
  busy?: boolean;
  onChange: (channel: string | undefined) => void;
}) {
  const [profiles, setProfiles] = useState<CameraPlaybackProfiles | 'error'>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    let timer: number;
    let retries = 10;
    /** @brief Получает список профилей, доступных по введённым параметрам подключения. */
    async function loadProfiles() {
      try {
        const reply = await api<CameraPlaybackProfiles>(
          `/cameras/${encodeURIComponent(id)}/profiles`,
          {
            signal: request.signal,
          },
        );
        if (!request.signal.aborted) setProfiles(reply);
      } catch (error) {
        if (request.signal.aborted) return;
        if (error instanceof ApiError && error.status === 429 && retries-- > 0) {
          timer = window.setTimeout(() => void loadProfiles(), 1000);
        } else {
          setProfiles('error');
        }
      }
    }
    void loadProfiles();
    return () => {
      request.abort();
      window.clearTimeout(timer);
    };
  }, [id, attempt]);

  if (profiles === 'error')
    return (
      <button
        type="button"
        class="button secondary"
        disabled={busy}
        onClick={() => {
          setProfiles(undefined);
          setAttempt((value) => value + 1);
        }}
      >
        Повторить загрузку профилей
      </button>
    );

  return (
    <select
      aria-label="Профиль потока"
      value={channel ?? profiles?.channel ?? ''}
      disabled={busy || !profiles || profiles.profiles.length < 2}
      onChange={(event) => {
        const { value } = event.currentTarget;
        onChange(value === profiles?.channel ? undefined : value);
      }}
    >
      {profiles ? (
        profiles.profiles.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.name}
            {profile.id === profiles.channel ? ' (по умолчанию)' : ''}
          </option>
        ))
      ) : (
        <option value="">Загружаем профили…</option>
      )}
    </select>
  );
}
