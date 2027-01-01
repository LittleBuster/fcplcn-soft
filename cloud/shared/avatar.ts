/**
 * @file avatar.ts
 * @brief Проверка формата и размера миниатюры профиля перед показом.
 */
/** Фото передаётся отдельно от сессии, только как миниатюра JPEG до 48 КиБ. */
export function readAvatar(response: unknown): string | null {
  const value =
    response && typeof response === 'object' && 'avatar' in response ? response.avatar : undefined;
  if (value === null) return null;
  if (
    typeof value !== 'string' ||
    value.length > 64 * 1024 ||
    value.length % 4 !== 0 ||
    !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    throw new Error('Облако вернуло некорректную фотографию.');
  return value;
}
