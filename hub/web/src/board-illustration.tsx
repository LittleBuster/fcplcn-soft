/**
 * @file board-illustration.tsx
 * @brief Виды плат PLC для карточек устройств.
 */
import currentBoardArt from '../../../firmware/web/board-art/fcplcn-161608-1v0.svg?raw';
import legacyBoardArt from '../../../firmware/web/board-art/fcplc-080806-3v1.svg?raw';
import kinconyB8Art from '../../../firmware/web/board-art/kincony-b8.svg?raw';
import kinconyB16Art from '../../../firmware/web/board-art/kincony-b16.svg?raw';
import waveshareArt from '../../../firmware/web/board-art/waveshare-lcd-4.svg?raw';
import { BoardArt } from './icons';

const kinconyB8BoardId = 'kincony-b8';
const kinconyB16BoardId = 'kincony-b16';
const waveshareBoardId = 'waveshare-lcd-4';

const boardArt = new Map([
  ['fcplcn-161608-1v0', currentBoardArt],
  ['fcplc-080806-3v1', legacyBoardArt],
  [kinconyB8BoardId, kinconyB8Art],
  [kinconyB16BoardId, kinconyB16Art],
  [waveshareBoardId, waveshareArt],
]);

/** @brief Определяет, нужна ли иллюстрация для конкретной модели ПЛК. */
export function usesModelBoardArt(boardId?: string | null) {
  return (
    boardId === kinconyB8BoardId || boardId === kinconyB16BoardId || boardId === waveshareBoardId
  );
}

/** @brief Подбирает подпись аппаратного профиля для карточки устройства. */
export function plcBoardLabel(boardId?: string | null) {
  return boardId && usesModelBoardArt(boardId) ? boardId.toUpperCase() : boardId;
}

/** @brief The model name beside this illustration supplies the accessible identity. */
export function PlcBoardIllustration({ boardId }: { boardId?: string | null }) {
  const art = boardId ? boardArt.get(boardId) : undefined;
  if (!art) return <BoardArt />;
  // Only the static SVG sources above enter the markup. Device data supplies the lookup key.
  return <span class="plc-board-illustration" dangerouslySetInnerHTML={{ __html: art }} />;
}
