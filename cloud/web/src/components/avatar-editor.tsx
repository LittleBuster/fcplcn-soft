/**
 * @file avatar-editor.tsx
 * @brief Выбор и предпросмотр фотографии профиля в Home и в облаке.
 */
import { useRef, useState } from 'preact/hooks';
import { Icon } from '../icons';
import '../styles/avatar-editor.css';

interface AvatarEditorProps {
  avatar: string | null;
  name: string;
  onSave: (value: string | null) => Promise<void>;
}

const side = 256;
const jpegPrefix = 'data:image/jpeg;base64,';

/** В профиль уходит только квадратная миниатюра, без исходного файла и EXIF. */
async function thumbnail(file: File) {
  if (file.size > 10 * 1024 * 1024) throw new Error('Выберите фото размером до 10 МБ.');
  const header = new DataView(await file.slice(0, 12).arrayBuffer());
  if (
    header.byteLength < 12 ||
    !(
      (file.type === 'image/jpeg' && header.getUint16(0) === 0xffd8) ||
      (file.type === 'image/png' && header.getUint32(0) === 0x89504e47) ||
      (file.type === 'image/webp' &&
        header.getUint32(0) === 0x52494646 &&
        header.getUint32(8) === 0x57454250)
    )
  )
    throw new Error('Выберите изображение в формате JPG, PNG или WebP.');

  const image = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = side;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Не удалось подготовить фото.');
    const { width, height } = image;
    const size = Math.min(width, height);
    ctx.fillStyle = '#20332f';
    ctx.fillRect(0, 0, side, side);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, (width - size) / 2, (height - size) / 2, size, size, 0, 0, side, side);
  } finally {
    image.close();
  }
  for (const quality of [0.9, 0.78, 0.65, 0.5]) {
    const data = canvas.toDataURL('image/jpeg', quality);
    // 48 КиБ JPEG занимают ровно 64 КиБ в base64.
    if (data.startsWith(jpegPrefix) && data.length <= jpegPrefix.length + 64 * 1024)
      return data.slice(jpegPrefix.length);
  }
  throw new Error('Не удалось сжать фото. Выберите другое изображение.');
}

/** @brief Preview a selected image and submit the cropped profile thumbnail. */
export function AvatarEditor({ avatar, name, onSave }: AvatarEditorProps) {
  const input = useRef<HTMLInputElement>(null);
  // undefined — без изменений, null — пользователь выбрал удаление.
  const [draft, setDraft] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const photo = draft === undefined ? avatar : draft;
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join('');

  function preview(value?: string | null) {
    setDraft(value);
    setError('');
    setStatus('');
  }

  async function choose(file: File) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      preview(await thumbnail(file));
    } catch (reason) {
      setError(
        reason instanceof Error && !(reason instanceof DOMException)
          ? reason.message
          : 'Не удалось прочитать фото. Выберите другое изображение.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (draft === undefined || busy) return;
    setBusy(true);
    setError('');
    try {
      await onSave(draft);
      setStatus(draft ? 'Фото сохранено.' : 'Фото удалено.');
      setDraft(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось сохранить фото.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="avatar-editor" role="group" aria-label="Фото профиля" aria-busy={busy}>
      <div class="avatar-editor-preview">
        {photo ? (
          <img src={jpegPrefix + photo} alt={`Фото профиля «${name}»`} />
        ) : (
          <span aria-hidden="true">{initials.toLocaleUpperCase('ru')}</span>
        )}
      </div>
      <div class="avatar-editor-controls">
        <input
          ref={input}
          type="file"
          hidden
          disabled={busy}
          accept="image/jpeg,image/png,image/webp"
          aria-label="Выбрать фото профиля"
          onChange={({ currentTarget }) => {
            const file = currentTarget.files?.[0];
            currentTarget.value = '';
            if (file) void choose(file);
          }}
        />
        <div class="avatar-editor-buttons">
          {draft === undefined ? (
            <>
              <button
                type="button"
                data-avatar-choose
                disabled={busy}
                onClick={() => input.current?.click()}
              >
                <Icon name="image" />
                {avatar ? 'Заменить фото' : 'Загрузить фото'}
              </button>
              {avatar && (
                <button
                  type="button"
                  disabled={busy}
                  data-avatar-remove
                  title="Удалить фото"
                  aria-label="Удалить фото"
                  onClick={() => preview(null)}
                >
                  <Icon name="trash" />
                </button>
              )}
            </>
          ) : (
            <>
              <button type="button" data-avatar-save disabled={busy} onClick={save}>
                {busy ? 'Сохранение…' : draft ? 'Сохранить фото' : 'Удалить фото'}
              </button>
              <button type="button" data-avatar-cancel disabled={busy} onClick={() => preview()}>
                Отмена
              </button>
            </>
          )}
        </div>
        {error ? (
          <div role="alert">{error}</div>
        ) : (
          <div role="status">
            {status ||
              (draft === null
                ? 'Вместо фото будут видны инициалы.'
                : draft
                  ? 'Предпросмотр фото профиля'
                  : 'JPG, PNG или WebP до 10 МБ')}
          </div>
        )}
      </div>
    </div>
  );
}
