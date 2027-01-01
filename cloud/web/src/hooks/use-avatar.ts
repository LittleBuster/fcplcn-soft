/**
 * @file use-avatar.ts
 * @brief Loading, updating and clearing the signed-in user’s profile picture.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CloudUser } from '../../../shared/api';
import { readAvatar } from '../../../shared/avatar';
import { api } from '../api';

/** Загружает фото только при смене пользователя или версии, а не при каждом опросе. */
export function useAvatar(user: Pick<CloudUser, 'id' | 'avatarVersion'> | null, admin = false) {
  const id = user?.id;
  const version = user?.avatarVersion;
  const route = admin ? '/admin/users/' + encodeURIComponent(id ?? '') + '/avatar' : '/auth/avatar';
  const [photo, setPhoto] = useState<{ id: string; value: string | null }>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => {
    setFailed(false);
    if (!id || !version) {
      setPhoto(undefined);
      return;
    }
    const request = new AbortController();
    pending.current = request;
    void api(route, undefined, 'GET', request.signal)
      .then(readAvatar)
      .then((value) => {
        if (!request.signal.aborted) setPhoto({ id, value });
      })
      .catch(() => {
        if (!request.signal.aborted) setFailed(true);
      });
    return () => request.abort();
  }, [id, version, route, attempt]);

  async function save(value: string | null) {
    if (!id) throw new Error('Войдите в учётную запись.');
    const result = readAvatar(await api(route, { avatar: value }));
    if (result !== value) throw new Error('Облако не подтвердило изменение фото.');
    pending.current?.abort();
    setPhoto({ id, value });
    setFailed(false);
  }

  return {
    avatar: photo?.id === id ? (photo?.value ?? null) : null,
    failed,
    retry: () => setAttempt((previous) => previous + 1),
    save,
  };
}
