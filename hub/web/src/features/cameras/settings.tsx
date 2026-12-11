/** @file Настройки IP-камеры и выбор ONVIF-профиля или канала RTSP. */
import { useEffect, useRef, useState } from 'preact/hooks';
import { MAX_RTSP_CHANNEL } from '../../../../shared/cameras.js';
import type {
  CameraDiscoveryCandidate,
  CameraInput,
  CameraProfile,
  CameraView,
} from '../../../../shared/cameras.js';
import { api, jsonBody } from '../../api';
import { Icon } from '../../icons';

const defaultRtspPath = '/Streaming/Channels/{channel}01';
const queryRtspPath = '/stream{channel0}';
const rtspChannels = Array.from({ length: MAX_RTSP_CHANNEL }, (_, index) => String(index + 1));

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
  };
}

interface CameraSettingsFormProps {
  camera?: CameraView;
  prefill?: CameraDiscoveryCandidate;
  onSaved: (camera: CameraView) => void;
  onDeleted?: () => void;
  onCancel?: () => void;
}

type Operation = 'profiles' | 'save' | 'delete';

export function CameraSettingsForm({
  camera,
  prefill,
  onSaved,
  onDeleted,
  onCancel,
}: CameraSettingsFormProps) {
  const [draft, setDraft] = useState(() => initialInput(camera, prefill));
  const [profiles, setProfiles] = useState<CameraProfile[]>(() =>
    camera?.settings?.protocol === 'onvif' && draft.channel
      ? [{ id: draft.channel, name: 'Сохранённый профиль' }]
      : [],
  );
  const [erasePassword, setErasePassword] = useState(false);
  const [pending, setPending] = useState<Operation | null>(null);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const login = useRef<HTMLInputElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (prefill) login.current?.focus();
  }, [prefill]);

  const route = camera && `/cameras/${encodeURIComponent(camera.id)}`;
  const onvif = draft.protocol === 'onvif';
  const settings = camera?.settings;
  const canKeepPassword =
    settings?.hasPassword &&
    settings.host === draft.host.trim() &&
    settings.username === draft.username.trim() &&
    settings.protocol === draft.protocol &&
    settings.onvifPort === draft.onvifPort &&
    settings.rtspPort === draft.rtspPort;

  function change(patch: Partial<CameraInput>, resetProfiles = false) {
    setError('');
    if (resetProfiles) setProfiles([]);
    setDraft((current) => ({
      ...current,
      ...(resetProfiles && current.protocol === 'onvif' ? { channel: '' } : {}),
      ...patch,
    }));
  }

  function input(): CameraInput {
    const { password, ...values } = draft;
    return {
      ...values,
      name: values.name.trim(),
      host: values.host.trim(),
      username: values.username.trim(),
      rtspPath: values.rtspPath.trim(),
      ...(erasePassword ? { password: '' } : password ? { password } : {}),
    };
  }

  async function run(operation: Operation, action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(operation);
    setError('');
    try {
      await action(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Не удалось выполнить операцию.');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(null);
    }
  }

  function findProfiles() {
    void run('profiles', async (signal) => {
      const { profiles } = await api<{ profiles: CameraProfile[] }>('/cameras/profiles', {
        method: 'POST',
        signal,
        ...jsonBody({
          ...input(),
          name: draft.name.trim() || 'Камера',
          ...(camera && { id: camera.id, baseRevision: camera.revision }),
        }),
      });
      if (signal.aborted) return;
      setProfiles(profiles);
      setDraft((current) => ({
        ...current,
        channel: profiles.some(({ id }) => id === current.channel)
          ? current.channel
          : profiles.length === 1
            ? profiles[0].id
            : '',
      }));
      if (!profiles.length) setError('Камера не сообщила ни одного канала ONVIF.');
    });
  }

  function save() {
    void run('save', async (signal) => {
      const saved = await api<CameraView>(route ?? '/cameras', {
        method: camera ? 'PUT' : 'POST',
        signal,
        ...jsonBody({ ...input(), ...(camera && { baseRevision: camera.revision }) }),
      });
      if (!signal.aborted) onSaved(saved);
    });
  }

  function remove() {
    if (!camera || !route || !window.confirm(`Удалить камеру «${camera.name}» из хаба?`)) return;
    void run('delete', async (signal) => {
      await api(route, {
        method: 'DELETE',
        signal,
        ...jsonBody({ baseRevision: camera.revision }),
      });
      if (!signal.aborted) onDeleted?.();
    });
  }

  return (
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
}
