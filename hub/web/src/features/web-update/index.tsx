/**
 * @file index.tsx
 * @brief Общий диалог обновления хаба и облачной панели.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { WebUpdate } from '../../../../shared/web-update.js';
import { useUpdate, type UpdateApi } from './use-update';
import './style.css';

export type { UpdateApi };

/** @brief Выделяет номер выпуска из строки с тремя числовыми частями. */
function versionNumber(value?: string) {
  return value && /^\d+\.\d+\.\d+$/.test(value) ? value : undefined;
}

/** @brief Строит ссылку на коммит или историю проверенного репозитория. */
function source(update: WebUpdate) {
  const { repository, version } = update;
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return;
  const path = version && /^[a-f0-9]{40}$/.test(version) ? 'commit/' + version : 'commits/main/';
  return 'https://github.com/' + repository + '/' + path;
}

/** @brief Объясняет состояние обновления хаба или облака. */
function statusText(update: WebUpdate | undefined, cloud: boolean) {
  if (!update) return 'Получаем сведения об обновлениях…';
  switch (update.status) {
    case 'available': {
      const version = versionNumber(update.availableVersion);
      return version
        ? 'Доступна версия ' + version
        : cloud
          ? 'Доступно обновление облака'
          : 'Доступно обновление хаба';
    }
    case 'checking':
      return 'Проверяем обновления…';
    case 'disabled':
      return update.message || 'Обновление через веб-панель недоступно.';
    case 'error':
      return update.message || 'Не удалось проверить обновления.';
    case 'updating':
      return update.message || (cloud ? 'Обновляем облако…' : 'Обновляем хаб…');
    case 'done':
      return cloud ? 'Облако обновлено.' : 'Хаб обновлён.';
    case 'current':
      return 'Установлена последняя версия.';
  }
}

interface Props {
  api: UpdateApi;
  icon: ComponentChildren;
  service: 'hub' | 'cloud';
  totp?: boolean;
  name: string;
  system: boolean;
  canOffer: boolean;
  onBusy?: (busy: boolean) => void;
  onUpdated?: () => void;
  showSource?: boolean;
}

/** @brief Показывает доступную версию и ход запрошенного обновления. */
export function SystemUpdates({
  api,
  icon,
  service,
  totp,
  name,
  system,
  canOffer,
  onBusy,
  onUpdated,
  showSource = true,
}: Props) {
  const { update, waiting, sending, reconnecting, interrupted, error, setError, request } =
    useUpdate(api, onUpdated);
  const cloud = service === 'cloud';
  const product = cloud ? 'Облако' : 'Хаб';
  const subject = cloud ? 'облака' : 'хаба';
  const status = statusText(update, cloud);
  const postponedKey = 'fcplcn-' + service + '-update-later';
  const [visible, setVisible] = useState(false);
  const postponed = useRef<string>('');
  const dialog = useRef<HTMLDialogElement>(null);
  const current =
    versionNumber(update?.currentVersion) ??
    (update?.current.startsWith('local-') ? 'Локальная сборка' : undefined);
  const available = !interrupted && update?.status === 'available' && !!update.version;
  const checking = !interrupted && (sending === 'check' || update?.status === 'checking');
  const disabled = update?.status === 'disabled';
  const locked = waiting || sending === 'install';
  const link = update && source(update);
  const progress = update?.status === 'updating' ? update.progress : undefined;

  useEffect(() => {
    onBusy?.(locked);
    return () => onBusy?.(false);
  }, [locked]);

  useEffect(() => {
    if (locked) return setVisible(true);
    if (
      !available ||
      !canOffer ||
      visible ||
      document.hidden ||
      document.fullscreenElement ||
      document.querySelector('dialog[open], [role="dialog"]') ||
      document.activeElement?.matches('input,textarea,select,iframe,[contenteditable=true]')
    )
      return;
    if (postponed.current === update.version) return;
    try {
      if (sessionStorage.getItem(postponedKey) === update.version) return;
    } catch {
      /* Учтём отказ до закрытия страницы. */
    }
    setVisible(true);
  }, [locked, update, canOffer]);

  useEffect(() => {
    if (!visible) return;
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, [visible]);

  /** @brief Откладывает предложение установки и скрывает окно, пока операция не началась. */
  function close() {
    if (locked) return;
    if (available && update.version) {
      postponed.current = update.version;
      try {
        sessionStorage.setItem(postponedKey, update.version);
      } catch {
        /* Повторный показ исключён и без хранилища. */
      }
    }
    setVisible(false);
    setError('');
  }

  /** @brief Открывает сведения о версии и при необходимости запускает проверку. */
  function check() {
    setVisible(true);
    if (!available && !checking && !disabled && !sending)
      request.current(interrupted || update?.status === 'updating' ? 'reconnect' : 'check');
  }

  /** @brief Отправляет действие обновления, исключая параллельный запуск. */
  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (locked || sending || disabled || checking) return;
    if (!available) return check();
    const form = event.currentTarget as HTMLFormElement;
    const fields = new FormData(form);
    request.current(
      'install',
      update.version,
      String(fields.get('adminPassword') || ''),
      totp ? String(fields.get('code') || '') : undefined,
    );
    form.reset();
  }

  const title = available && !locked ? status : 'Обновления';
  /** @brief Подбирает пояснение для прерванного обновления или ожидания связи. */
  function message() {
    if (interrupted) return interrupted;
    if (locked) {
      if (reconnecting)
        return cloud
          ? 'Ожидаем подключения к облаку после перезапуска…'
          : 'Ожидаем подключения к хабу после перезапуска…';
      return update?.status === 'updating' ? status : 'Запускаем обновление…';
    }
    if (checking) return 'Проверяем обновления…';
    if (available)
      return cloud
        ? 'Облако создаст резервную копию и перезапустится. Локальные хабы продолжат работать. Страница обновится автоматически.'
        : 'Хаб создаст резервную копию и перезапустится. Запись камер ненадолго прервётся. Страница обновится автоматически.';
    return status;
  }

  return (
    <>
      {system && (
        <section class="panel hub-update-row" data-status={update?.status}>
          {icon}
          <div>
            <h2>
              Обновления {subject}
              {current && <small> · {current}</small>}
            </h2>
            <p>{interrupted || status}</p>
          </div>
          {!disabled && (
            <button
              class="button secondary"
              type="button"
              aria-haspopup="dialog"
              onClick={check}
              disabled={locked || !!sending}
            >
              {interrupted
                ? 'Подключиться снова'
                : available
                  ? 'Посмотреть обновление'
                  : 'Проверить обновления'}
            </button>
          )}
        </section>
      )}
      {visible && (
        <dialog
          class="hub-update-dialog"
          ref={dialog}
          data-status={locked ? 'updating' : update?.status}
          aria-labelledby="hub-update-title"
          aria-describedby="hub-update-message"
          onCancel={(event) => {
            event.preventDefault();
            close();
          }}
        >
          <form onSubmit={submit}>
            <header>
              <h2 id="hub-update-title" tabIndex={-1} autoFocus>
                {title}
              </h2>
              {!locked && (
                <button class="hub-update-close" type="button" aria-label="Закрыть" onClick={close}>
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.75"
                    stroke-linecap="round"
                    aria-hidden="true"
                  >
                    <path d="M6 6l12 12M6 18 18 6" />
                  </svg>
                </button>
              )}
            </header>
            <div class="hub-update-source">
              <span>
                {name} {product}
                {current && ' · ' + current}
              </span>
              {showSource && link && !locked && (
                <a href={link} target="_blank" rel="noopener noreferrer">
                  GitHub · main ↗
                </a>
              )}
            </div>
            <p id="hub-update-message" role="status">
              {message()}
            </p>
            {locked ? (
              <div class="hub-update-meter">
                <progress
                  value={progress}
                  max="100"
                  aria-label={'Обновление ' + subject}
                  aria-describedby="hub-update-message"
                />
                {progress != null && <span aria-hidden="true">{Math.round(progress)}%</span>}
              </div>
            ) : (
              <>
                {available && (
                  <label key={update.version} class="hub-update-secret">
                    Пароль администратора {subject}
                    <input
                      type="password"
                      autoComplete="current-password"
                      name="adminPassword"
                      maxLength={256}
                      required={cloud}
                      placeholder={cloud ? undefined : 'Оставьте пустым, если пароля нет'}
                    />
                  </label>
                )}
                {available && totp && (
                  <label key={'code-' + update.version} class="hub-update-secret">
                    Код из приложения для аутентификации
                    <input
                      name="code"
                      autoComplete="one-time-code"
                      inputMode="numeric"
                      required
                      pattern="[0-9]{6}"
                      maxLength={6}
                      placeholder="6 цифр"
                    />
                  </label>
                )}
                {error && <p role="alert">{error}</p>}
                <div class="hub-update-actions">
                  <button type="button" class="button secondary" onClick={close}>
                    {available ? 'Позже' : 'Закрыть'}
                  </button>
                  {!disabled && (
                    <button type="submit" class="button" disabled={checking || !!sending}>
                      {interrupted
                        ? 'Подключиться снова'
                        : available
                          ? 'Обновить и перезапустить'
                          : checking
                            ? 'Проверяем…'
                            : 'Проверить'}
                    </button>
                  )}
                </div>
              </>
            )}
          </form>
        </dialog>
      )}
    </>
  );
}
