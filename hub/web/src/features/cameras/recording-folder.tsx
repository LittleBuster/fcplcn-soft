/**
 * @file recording-folder.tsx
 * @brief Выбор каталога на диске регистратора. Браузер не работает с локальными файлами.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import {
  MAX_CAMERA_ARCHIVE_FOLDER_DEPTH,
  cameraArchiveFolder,
  type CameraView,
} from '../../../../shared/cameras.js';
import { api, jsonBody } from '../../api';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { Icon } from '../../icons';
import './recording-folder.css';

const route = '/cameras/archive-folders';
/** @brief Вычисляет путь к родительскому каталогу регистратора. */
const parent = (path: string) => path.split('/').slice(0, -1).join('/');
/** @brief Формирует путь к выбранной подпапке. */
const child = (path: string, name: string) => (path ? path + '/' : '') + name;

type ArchiveFolders = { root?: string; folders: string[] };

/** @brief Позволяет выбрать или создать каталог на диске регистратора. */
export function RecordingFolderDialog({
  camera,
  selected,
  choose,
  close,
}: {
  camera?: CameraView;
  selected: string;
  choose: (path: string, camera?: CameraView) => void;
  close: () => void;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [storage, setStorage] = useState<ArchiveFolders>();
  const [opened, setOpened] = useState<string>();
  const [newName, setNewName] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useHistoryDialog(dialog);

  useEffect(() => {
    const request = new AbortController();
    setError('');
    void api<ArchiveFolders>(route, { signal: request.signal })
      .then((result) => {
        if (!request.signal.aborted) setStorage(result);
      })
      .catch((reason) => {
        if (!request.signal.aborted)
          setError(
            reason instanceof Error ? reason.message : 'Не удалось прочитать папки на хабе.',
          );
      });
    return () => {
      request.abort();
      pending.current?.abort();
    };
  }, [reload]);

  // Show the saved folder among its siblings without preselecting its parent.
  const path = opened ?? parent(selected);
  const parts = path ? path.split('/') : [];
  const folders = storage?.folders.filter((folder) => parent(folder) === path) ?? [];
  const creating = newName !== null;
  const target = creating ? child(path, newName.trim()) : (opened ?? selected);
  const valid = cameraArchiveFolder(target) && !newName?.includes('/');

  useEffect(() => {
    if (creating) nameInput.current?.focus();
  }, [creating]);

  /** @brief Запрашивает содержимое выбранной папки у регистратора. */
  function navigate(folder: string) {
    setOpened(folder);
    setNewName(null);
    setError('');
  }

  /** @brief Запрещает закрытие выбора папки во время сохранения. */
  function dismiss() {
    if (pending.current) return;
    dialog.current?.close();
    close();
  }

  /** @brief Применяет проверенный путь для записи видео. */
  async function save() {
    if (!storage || !valid || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError('');
    try {
      const result = await api<{ folder: string; camera?: CameraView }>(route, {
        method: 'POST',
        signal: request.signal,
        ...jsonBody({
          folder: target,
          ...(camera && { id: camera.id, baseRevision: camera.revision }),
        }),
      });
      if (request.signal.aborted) return;
      if (result.folder !== target || (camera && result.camera?.id !== camera.id))
        throw new Error('Хаб не подтвердил выбор папки.');
      dialog.current?.close();
      choose(result.folder, result.camera);
    } catch (reason) {
      if (!request.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Не удалось сохранить папку.');
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  return (
    <dialog
      class="recording-folder-dialog"
      ref={dialog}
      aria-labelledby={title}
      data-camera-folder-dialog
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <header>
        <Icon name="folder" />
        <div>
          <h2 id={title}>Папка для записи</h2>
          <p>{camera?.name ?? 'Новая камера'} · Хранилище хаба</p>
        </div>
      </header>
      {storage ? (
        <fieldset disabled={saving}>
          {storage.root && <code>{storage.root}</code>}
          <nav aria-label="Путь в хранилище записей">
            <button type="button" onClick={() => navigate('')} data-camera-folder-root>
              Хранилище
            </button>
            {parts.map((part, i) => (
              <button
                type="button"
                key={i}
                onClick={() => navigate(parts.slice(0, i + 1).join('/'))}
              >
                <span aria-hidden="true">›</span> {part}
              </button>
            ))}
          </nav>
          <div class="recording-folder-list" key={path}>
            {path && (
              <button type="button" onClick={() => navigate(parent(path))}>
                <Icon name="back" /> На уровень выше
              </button>
            )}
            {folders.map((folder) => (
              <button
                type="button"
                key={folder}
                data-camera-folder-entry={folder}
                onClick={() => navigate(folder)}
              >
                <Icon name="folder" />
                <span>{folder.split('/').at(-1)}</span>
                {folder === selected && (
                  <small>
                    <Icon name="check" />
                    Текущая
                  </small>
                )}
                <Icon name="arrow" />
              </button>
            ))}
            {!folders.length && <p>Вложенных папок нет</p>}
          </div>
          {creating ? (
            <label>
              Имя новой папки
              <input
                ref={nameInput}
                maxLength={64}
                value={newName}
                placeholder="Например, Гараж"
                data-camera-folder-name
                onInput={(event) => {
                  setNewName(event.currentTarget.value);
                  setError('');
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.isComposing) {
                    event.preventDefault();
                    void save();
                  }
                }}
              />
              {!valid && newName && (
                <span class="camera-error">
                  Начните с буквы или цифры. Допустимы пробелы, дефис и подчёркивание.
                </span>
              )}
            </label>
          ) : (
            parts.length < MAX_CAMERA_ARCHIVE_FOLDER_DEPTH && (
              <button
                type="button"
                class="button secondary"
                onClick={() => {
                  setNewName('');
                  setError('');
                }}
                data-camera-folder-new
              >
                <Icon name="folder" /> Новая папка
              </button>
            )
          )}
          <p class="recording-folder-destination">
            {valid ? (
              <>
                Записывать в <strong>{target}</strong>
              </>
            ) : creating ? (
              'Введите имя новой папки.'
            ) : (
              'Откройте папку или создайте новую.'
            )}
          </p>
        </fieldset>
      ) : (
        !error && <p role="status">Загружаем папки с хаба…</p>
      )}
      {error && (
        <p class="camera-error" role="alert">
          {error}
        </p>
      )}
      <footer>
        <button
          type="button"
          class="button secondary"
          disabled={saving}
          onClick={dismiss}
          data-camera-folder-cancel
        >
          Отмена
        </button>
        {!storage && error ? (
          <button type="button" class="button" onClick={() => setReload((i) => i + 1)}>
            Повторить
          </button>
        ) : (
          <button
            type="button"
            class="button"
            data-camera-folder-confirm
            disabled={!storage || !valid || saving}
            onClick={() => void save()}
          >
            {saving ? 'Сохраняем…' : creating ? 'Создать и выбрать' : 'Выбрать папку'}
          </button>
        )}
      </footer>
    </dialog>
  );
}
