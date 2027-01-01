/**
 * @file layout-api.ts
 * @brief Персональный порядок плиток в облаке либо общая раскладка локального хаба.
 */
import { isTileLayout, maxTileRevision, type TileLayout } from '../../../../shared/tile-layout.js';
import { api, ApiError, jsonBody } from '../../api';
import { cloudUserId, homeId, portal } from '../../portal';

export type { TileLayout };

/** @brief У локального хаба одна учётная запись, а localStorage уже разделён по адресам. */
export function layoutScope(): string {
  return portal ? `cloud.${homeId}.${cloudUserId()}` : 'hub';
}

/** @brief Проверяет сеанс и ревизию при обмене раскладкой с сервером. */
async function requestLayout(update?: TileLayout): Promise<TileLayout> {
  const scope = layoutScope();
  if (portal && !cloudUserId()) throw new ApiError('Обновите страницу для проверки сеанса.', 401);
  const value = await api<unknown>('/tile-layout', {
    cache: 'no-store',
    redirect: 'error',
    ...(update ? { method: 'PATCH', ...jsonBody(update) } : {}),
  });
  if (scope !== layoutScope()) throw new ApiError('Сеанс изменился. Обновите страницу.', 401);
  if (!isTileLayout(value)) throw new ApiError('Не удалось прочитать раскладку плиток.', 502);
  if (
    update &&
    (value.revision !== update.revision + 1 ||
      value.order.length !== update.order.length ||
      value.order.some((id, index) => id !== update.order[index]))
  )
    throw new ApiError('Сервер не подтвердил сохранение раскладки.', 502);
  return value;
}

/** @brief Загружает сохранённый порядок плиток текущего дома. */
export function getTileLayout(): Promise<TileLayout> {
  return requestLayout();
}

/** @brief Сохраняет новый порядок с ревизией прочитанной раскладки. */
export async function saveTileLayout(layout: TileLayout): Promise<TileLayout> {
  if (!isTileLayout(layout) || layout.revision >= maxTileRevision)
    throw new ApiError('Проверьте порядок плиток и версию раскладки.', 400);
  return requestLayout({ revision: layout.revision, order: [...layout.order] });
}
