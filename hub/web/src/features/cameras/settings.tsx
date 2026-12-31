/**
 * @file settings.tsx
 * @brief Настройки IP-камеры и выбор ONVIF-профиля или канала RTSP.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import {
  DEFAULT_CAMERA_ARCHIVE_FOLDER,
  DEFAULT_CAMERA_RETENTION_DAYS,
  MAX_CAMERA_RETENTION_DAYS,
  MAX_RTSP_CHANNEL,
  cameraArchiveFolder,
} from '../../../../shared/cameras.js';
import type {
  CameraDiscoveryCandidate,
  CameraInput,
  CameraProfile,
  CameraProfileDiscovery,
  CameraRecordingSettings,
  CameraView,
} from '../../../../shared/cameras.js';
import { api, jsonBody } from '../../api';
import { useConfirmAction } from '../../hooks/use-confirm-action';
import { Icon } from '../../icons';
import { RecordingFolderDialog } from './recording-folder';

const defaultRtspPath = '/Streaming/Channels/{channel}01';
const queryRtspPath = '/stream{channel0}';
const rtspChannels = Array.from({ length: MAX_RTSP_CHANNEL }, (_, index) => String(index + 1));
const defaultRecording: CameraRecordingSettings = {
  enabled: false,
  channel: '',
  retentionDays: DEFAULT_CAMERA_RETENTION_DAYS,
  folder: DEFAULT_CAMERA_ARCHIVE_FOLDER,
};

/** @brief Формирует начальные значения полей новой или существующей камеры. */
function initialInput(camera?: CameraView, prefill?: CameraDiscoveryCandidate): CameraInput {
  const { settings } = camera ?? {};
  return {
    name: camera?.name ?? prefill?.name ?? '',
    host: settings?.host ?? prefill?.host ?? '',
    protocol: settings?.protocol ?? 'onvif',
    onvifPort: settings?.onvifPort ?? prefill?.onvifPort ?? 80,
    rtspPort: settings?.rtspPort ?? 554,
    rtspPath: settings?.rtspPath ?? defaultRtspPath,
    rtspAuthentication: settings?.rtspAuthentication ?? 'userinfo',
    channel: settings?.channel ?? '',
    username: settings?.username ?? '',
    ...(settings?.recording && { recording: settings.recording }),
  };
}

export interface CameraSettingsFormProps {
  camera?: CameraView;
  prefill?: CameraDiscoveryCandidate;
  onSaved: (camera: CameraView) => void;
  onFolderSaved?: (camera: CameraView) => void;
  onDeleted?: (cleanupPending: boolean) => void;
  onCancel?: () => void;
  onSaving?: (busy: boolean) => void;
}

type Operation = 'profiles' | 'save' | 'delete';

/** @brief Редактирует подключение, профили и параметры записи одной камеры. */
export function CameraSettingsForm({
  camera,
  prefill,
  onSaved,
  onFolderSaved,
  onDeleted,
  onCancel,
  onSaving,
}: CameraSettingsFormProps) {
  const [draft, setDraft] = useState(() => initialInput(camera, prefill));
  const [discovery, setDiscovery] = useState<CameraProfileDiscovery>();
  const [erasePassword, setErasePassword] = useState(false);
  const [pending, setPending] = useState<Operation | null>(null);
  const confirmDelete = useConfirmAction(camera?.id, camera?.revision, pending);
  const [error, setError] = useState('');
  const [folderTrigger, setFolderTrigger] = useState<HTMLButtonElement | null>(null);
  const [folderNotice, setFolderNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  const login = useRef<HTMLInputElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (prefill) login.current?.focus();
  }, [prefill]);

  const route = camera && `/cameras/${encodeURIComponent(camera.id)}`;
  const onvif = draft.protocol === 'onvif';
  const recording = draft.recording ?? defaultRecording;
  const settings = camera?.settings;
  const profiles = [...(discovery?.profiles ?? settings?.profiles ?? [])];
  for (const id of new Set([draft.channel, recording.channel])) {
    if (id && !profiles.some((profile) => profile.id === id))
      profiles.push({ id, name: id === draft.channel ? 'Сохранённый профиль' : 'Профиль записи' });
  }
  const canKeepPassword =
    settings?.hasPassword &&
    settings.host === draft.host.trim() &&
    settings.username === draft.username.trim() &&
    settings.protocol === draft.protocol &&
    settings.onvifPort === draft.onvifPort &&
    settings.rtspPort === draft.rtspPort;

  /** @brief Обновляет черновик камеры и при необходимости сбрасывает профили. */
  function change(patch: Partial<CameraInput>, resetProfiles = false) {
    setError('');
    if (resetProfiles) setDiscovery({ profiles: [] });
    setDraft((current) => ({
      ...current,
      ...(resetProfiles && current.protocol === 'onvif' ? { channel: '' } : {}),
      ...(resetProfiles &&
        (patch.protocol || current.protocol === 'onvif') &&
        current.recording && {
          recording: { ...current.recording, channel: patch.protocol === 'rtsp' ? '1' : '' },
        }),
      ...patch,
    }));
  }

  /** @brief Собирает настройки камеры и передаёт пароль только при его изменении. */
  function input(): CameraInput {
    const { password, ...values } = draft;
    const folder = recording.folder.trim();
    const preferences = values.recording && {
      ...recording,
      folder:
        recording.enabled || cameraArchiveFolder(folder) ? folder : DEFAULT_CAMERA_ARCHIVE_FOLDER,
      retentionDays:
        recording.enabled ||
        (recording.retentionDays >= 1 && recording.retentionDays <= MAX_CAMERA_RETENTION_DAYS)
          ? recording.retentionDays
          : DEFAULT_CAMERA_RETENTION_DAYS,
    };
    return {
      ...values,
      name: values.name.trim(),
      host: values.host.trim(),
      username: values.username.trim(),
      rtspPath: values.rtspPath.trim(),
      ...(preferences && { recording: preferences }),
      ...(erasePassword ? { password: '' } : password ? { password } : {}),
    };
  }

  /** @brief Запускает одну операцию формы с поддержкой отмены запроса. */
  async function run(operation: Operation, action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    if (operation !== 'profiles') onSaving?.(true);
    setPending(operation);
    setError('');
    try {
      await action(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Не удалось выполнить операцию.');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setPending(null);
        if (operation !== 'profiles') onSaving?.(false);
      }
    }
  }

  /** @brief Проверяет подключение и загружает доступные профили камеры. */
  function findProfiles() {
    void run('profiles', async (signal) => {
      const { recording: _recording, ...connection } = input();
      const result = await api<CameraProfileDiscovery>('/cameras/profiles', {
        method: 'POST',
        signal,
        ...jsonBody({
          ...connection,
          name: draft.name.trim() || 'Камера',
          ...(camera && { id: camera.id, baseRevision: camera.revision }),
        }),
      });
      if (signal.aborted) return;
      const { profiles } = result;
      if (!profiles.length) {
        setError('Камера не сообщила ни одного канала ONVIF.');
        return;
      }
      setDiscovery(result);
      /** @brief Сохраняет выбранный профиль, пока он есть в ответе камеры. */
      const selected = (value: string) =>
        profiles.some(({ id }) => id === value)
          ? value
          : profiles.length === 1
            ? profiles[0].id
            : '';
      setDraft((current) => ({
        ...current,
        channel: selected(current.channel),
        ...(current.recording && {
          recording: { ...current.recording, channel: selected(current.recording.channel) },
        }),
      }));
    });
  }

  /** @brief Отправляет настройки новой или существующей камеры на хаб. */
  function save() {
    void run('save', async (signal) => {
      const saved = await api<CameraView>(route ?? '/cameras', {
        method: camera ? 'PUT' : 'POST',
        signal,
        ...jsonBody({
          ...input(),
          ...(discovery?.profiles.length && !discovery.saved && { profiles: discovery.profiles }),
          ...(camera && { baseRevision: camera.revision }),
        }),
      });
      if (!signal.aborted) onSaved(saved);
    });
  }

  /** @brief Запрашивает удаление камеры, открытой в редакторе. */
  async function remove() {
    if (
      !camera ||
      !route ||
      !(await confirmDelete(
        `Удалить камеру «${camera.name}» вместе со всеми её записями в архиве хаба?`,
        'Удалить камеру',
        true,
      ))
    )
      return;
    void run('delete', async (signal) => {
      const { cleanupPending } = await api<{ cleanupPending?: boolean }>(route, {
        method: 'DELETE',
        signal,
        ...jsonBody({ baseRevision: camera.revision }),
      });
      if (!signal.aborted) onDeleted?.(cleanupPending === true);
    });
  }

  /** @brief Возвращает управление форме после выбора каталога записи. */
  function closeFolder() {
    setFolderTrigger(null);
    folderTrigger?.focus({ preventScroll: true });
  }

  const form = (
    <form
      class="camera-settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <fieldset disabled={Boolean(pending)}>
        <legend class="visually-hidden">Подключение камеры</legend>
        <div class="camera-fields">
          <label>
            Название
            <input
              data-camera-field="name"
              maxlength={96}
              placeholder="Подъезд"
              value={draft.name}
              onInput={(event) => change({ name: event.currentTarget.value })}
              required
            />
          </label>
          <label>
            IP-адрес
            <input
              data-camera-field="host"
              placeholder="192.168.1.70"
              value={draft.host}
              onInput={(event) => change({ host: event.currentTarget.value }, true)}
              autocapitalize="off"
              autocomplete="off"
              spellcheck={false}
              required
            />
          </label>
          <label>
            Логин
            <input
              data-camera-field="username"
              ref={login}
              maxlength={128}
              value={draft.username}
              onInput={(event) => change({ username: event.currentTarget.value }, true)}
              autocapitalize="off"
              autocomplete="off"
              spellcheck={false}
            />
          </label>
          <label>
            Пароль
            <input
              data-camera-field="password"
              type="password"
              maxlength={256}
              value={draft.password ?? ''}
              placeholder={canKeepPassword && !erasePassword ? 'Сохранённый пароль' : undefined}
              onInput={(event) => {
                setErasePassword(false);
                change({ password: event.currentTarget.value }, true);
              }}
              autocomplete="new-password"
            />
          </label>
          {settings?.hasPassword && (
            <label class="camera-clear-password">
              <input
                type="checkbox"
                checked={erasePassword}
                onChange={(event) => {
                  setErasePassword(event.currentTarget.checked);
                  change({ password: undefined }, true);
                }}
              />
              Удалить сохранённый пароль
            </label>
          )}
          <label>
            Источник снимка
            <select
              data-camera-field="protocol"
              value={draft.protocol}
              onChange={(event) => {
                const protocol = event.currentTarget.value === 'onvif' ? 'onvif' : 'rtsp';
                change(
                  protocol === 'onvif'
                    ? { protocol, channel: '' }
                    : {
                        protocol,
                        channel: '1',
                        rtspPath:
                          draft.rtspPath ||
                          (draft.rtspAuthentication === 'query' ? queryRtspPath : defaultRtspPath),
                      },
                  true,
                );
              }}
            >
              <option value="onvif">ONVIF</option>
              <option value="rtsp">RTSP</option>
            </select>
          </label>
          <label>
            {onvif ? 'Порт ONVIF' : 'Порт RTSP'}
            <input
              key={draft.protocol}
              data-camera-field={onvif ? 'onvifPort' : 'rtspPort'}
              type="number"
              min={1}
              max={65535}
              value={(onvif ? draft.onvifPort : draft.rtspPort) || ''}
              onInput={(event) => {
                const port = Number(event.currentTarget.value);
                if (onvif) change({ onvifPort: port }, true);
                else change({ rtspPort: port });
              }}
              required
            />
          </label>
          <label>
            Канал
            <select
              data-camera-field="channel"
              value={draft.channel}
              onChange={(event) => change({ channel: event.currentTarget.value })}
              required
            >
              {onvif ? (
                <>
                  <option value="">
                    {profiles.length ? 'Выберите канал' : 'Сначала получите каналы'}
                  </option>
                  {profiles.map(({ id, name }) => (
                    <option value={id} key={id}>
                      {name}
                    </option>
                  ))}
                </>
              ) : (
                rtspChannels.map((channel) => (
                  <option value={channel} key={channel}>
                    {channel}
                  </option>
                ))
              )}
            </select>
          </label>
          {onvif ? (
            <button
              type="button"
              class="button secondary camera-profile-search"
              data-camera-profiles
              onClick={findProfiles}
              disabled={!draft.host.trim() || draft.onvifPort < 1 || draft.onvifPort > 65535}
            >
              <Icon name="search" />
              {pending === 'profiles' ? 'Ищем каналы…' : 'Получить каналы'}
            </button>
          ) : (
            <>
              <label>
                Путь RTSP
                <input
                  data-camera-field="rtspPath"
                  value={draft.rtspPath}
                  maxlength={512}
                  onInput={(event) => change({ rtspPath: event.currentTarget.value })}
                  autocapitalize="off"
                  autocomplete="off"
                  spellcheck={false}
                  required
                />
              </label>
              <label class="camera-rtsp-authentication">
                Учётные данные RTSP
                <select
                  data-camera-field="rtspAuthentication"
                  value={draft.rtspAuthentication}
                  onChange={(event) => {
                    const query = event.currentTarget.value === 'query';
                    change({
                      rtspAuthentication: query ? 'query' : 'userinfo',
                      ...(query && (!draft.rtspPath.trim() || draft.rtspPath === defaultRtspPath)
                        ? { rtspPath: queryRtspPath }
                        : {}),
                    });
                  }}
                >
                  <option value="userinfo">Стандартная RTSP</option>
                  <option value="query">В параметрах URL</option>
                </select>
              </label>
            </>
          )}
        </div>
        {!onvif && (
          <p class="camera-form-hint">
            {draft.rtspAuthentication === 'query' && (
              <>
                Параметры <code>username</code> и <code>password</code> берутся из полей выше.{' '}
              </>
            )}
            В пути RTSP <code>{'{channel}'}</code> подставляет номер канала, а{' '}
            <code>{'{channel0}'}</code> нумерует каналы с нуля. Для канала 1 путь{' '}
            <code>{queryRtspPath}</code> даст <code>/stream0</code>.
          </p>
        )}
        <RecordingSettings
          value={recording}
          liveChannel={draft.channel}
          profiles={onvif ? profiles : rtspChannels.map((id) => ({ id, name: id }))}
          change={(patch) => change({ recording: { ...recording, ...patch } })}
          openFolder={setFolderTrigger}
          folderNotice={folderNotice}
        />
        <div class="camera-form-actions">
          {onDeleted && (
            <button
              type="button"
              class="button secondary camera-delete"
              onClick={remove}
              data-camera-delete
            >
              <Icon name="trash" />
              {pending === 'delete' ? 'Удаляем…' : 'Удалить камеру'}
            </button>
          )}
          {onCancel && (
            <button type="button" class="button secondary" onClick={onCancel}>
              Отмена
            </button>
          )}
          <button type="submit" class="button" disabled={!draft.channel} data-camera-save>
            {pending === 'save' ? 'Сохраняем…' : camera ? 'Сохранить' : 'Добавить камеру'}
          </button>
        </div>
      </fieldset>
      {error && (
        <p class="camera-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );

  return (
    <>
      {form}
      {folderTrigger && (
        <RecordingFolderDialog
          camera={camera}
          selected={recording.folder}
          close={closeFolder}
          choose={(folder, updated) => {
            change({ recording: { ...recording, folder } });
            if (updated) onFolderSaved?.(updated);
            setFolderNotice(
              !updated
                ? 'Папка выбрана. Добавьте камеру, чтобы начать запись.'
                : updated.settings?.recording?.enabled
                  ? 'Папка сохранена.'
                  : 'Папка сохранена. Нажмите «Сохранить», чтобы включить запись.',
            );
            closeFolder();
          }}
        />
      )}
    </>
  );
}

/** @brief Показывает параметры хранения и записи видео для текущей камеры. */
function RecordingSettings({
  value,
  liveChannel,
  profiles,
  change,
  openFolder,
  folderNotice,
}: {
  value: CameraRecordingSettings;
  liveChannel: string;
  profiles: CameraProfile[];
  change: (patch: Partial<CameraRecordingSettings>) => void;
  openFolder: (button: HTMLButtonElement) => void;
  folderNotice: string;
}) {
  const folderField = useId();

  return (
    <div class="camera-recording-settings">
      <label class="camera-recording-toggle">
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(event) =>
            change({
              enabled: event.currentTarget.checked,
              channel: value.channel || liveChannel,
            })
          }
          data-camera-recording-enabled
        />
        Постоянная запись
      </label>
      {value.enabled && (
        <div class="camera-fields">
          <label>
            Поток для записи
            <select
              value={value.channel}
              onChange={(event) => change({ channel: event.currentTarget.value })}
              required
              data-camera-recording-channel
            >
              <option value="">
                {profiles.length ? 'Выберите поток' : 'Получите каналы камеры'}
              </option>
              {profiles.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Срок хранения, дней
            <input
              type="number"
              min={1}
              max={MAX_CAMERA_RETENTION_DAYS}
              value={value.retentionDays || ''}
              onInput={(event) => change({ retentionDays: Number(event.currentTarget.value) })}
              required
              data-camera-recording-retention
            />
          </label>
          <div class="camera-recording-folder">
            <label for={folderField}>Папка для записи</label>
            <div class="recording-folder-field">
              <input
                id={folderField}
                value={value.folder}
                title={value.folder}
                readOnly
                data-camera-recording-folder
              />
              <button
                type="button"
                class="button secondary"
                aria-haspopup="dialog"
                onClick={(event) => openFolder(event.currentTarget)}
                data-camera-folder-open
              >
                <Icon name="folder" /> Выбрать
              </button>
            </div>
            {folderNotice && (
              <span class="camera-form-hint" role="status">
                {folderNotice}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
