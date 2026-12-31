/**
 * @file user-photo.tsx
 * @brief Profile picture display and editing controls for the active account.
 */
import { AvatarEditor } from './avatar-editor';
import type { useAvatar } from '../hooks/use-avatar';

/** @brief Show the saved profile picture and offer replacement or removal. */
export function UserPhoto({
  name,
  photo,
  onSaved,
}: {
  name: string;
  photo: ReturnType<typeof useAvatar>;
  onSaved: () => void;
}) {
  if (photo.failed)
    return (
      <div class="notice error" role="status">
        Не удалось загрузить фото.
        <button type="button" class="text-button" onClick={photo.retry}>
          Повторить
        </button>
      </div>
    );
  return (
    <AvatarEditor
      name={name}
      avatar={photo.avatar}
      onSave={async (value) => {
        await photo.save(value);
        onSaved();
      }}
    />
  );
}
