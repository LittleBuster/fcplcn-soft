/**
 * @file cloud.tsx
 * @brief Привязка локального хаба к облаку и отображение состояния исходящего соединения.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { HubCloudView } from '../../shared/cloud.js';
import { api, ApiError, jsonBody } from './api';
import { Icon } from './icons';
import './cloud.css';

/** @brief Форматирует время последнего подключения или подпись для ещё не подключавшегося хаба. */
const date = (value: string | null) =>
  value ? new Date(value).toLocaleString('ru-RU') : 'Ещё не подключался';

const DEFAULT_HTTPS_PORT = '443';

/** @brief Разбирает адрес подключения к облаку для формы хаба. */
function parseAddress(input: string) {
  const address = input.trim();
  const scheme = /^[a-z][a-z\d+.-]*:\/\//i.exec(address)?.[0];
  const authority = scheme ? address.slice(scheme.length) : address;
  const bareIpv6 =
    !scheme && !address.startsWith('[') && address.indexOf(':') !== address.lastIndexOf(':');
  const target = new URL(scheme ? address : `https://${bareIpv6 ? `[${address}]` : address}`);
  if (
    !['https:', 'http:'].includes(target.protocol) ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    target.pathname !== '/'
  )
    throw new Error('Укажите корневой адрес облака.');
  // URL normalizes explicit standard ports away. Keep them if a full address was pasted.
  const explicitPort = bareIpv6 ? undefined : /:(\d+)\/?$/.exec(authority)?.[1];
  if (explicitPort && Number(explicitPort) === 0) throw new Error('Укажите порт от 1 до 65535.');
  return { target, port: explicitPort ? String(Number(explicitPort)) : undefined };
}

/** @brief Подготавливает сохранённый адрес для редактирования. */
const editableAddress = (url: URL) =>
  url.protocol === 'http:' ? `http://${url.hostname}` : url.hostname;

/** @brief Показывает живой статус облака отдельно от редактируемых полей привязки. */
export function CloudPanel() {
  // Живой статус соединения не заменяет несохранённые поля привязки.
  const [view, setView] = useState<HubCloudView | null>(null);
  const [address, setAddress] = useState('');
  const [port, setPort] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const mounted = useRef(true);
  const pending = useRef(false);
  const loading = useRef<AbortController | null>(null);
  const dirty = useRef(false);
  const portValue =
    port ?? (address.trim().toLowerCase().startsWith('http://') ? '80' : DEFAULT_HTTPS_PORT);

  /** @brief Заполняет поля сервера по сохранённому адресу подключения. */
  function setEndpoint(origin: string) {
    const url = origin ? new URL(origin) : null;
    setAddress(url ? editableAddress(url) : '');
    setPort(url?.port || null);
  }

  /** @brief Обновляет статус без параллельных опросов и не затирает несохранённые URL и имя. */
  async function load() {
    if (pending.current || loading.current) return;
    const request = new AbortController();
    loading.current = request;
    try {
      const next = await api<HubCloudView>('/cloud', { signal: request.signal });
      if (!mounted.current || request.signal.aborted) return;
      setView(next);
      if (!dirty.current) {
        setEndpoint(next.config.url);
        setName(next.config.name);
      }
      setLoadError('');
    } catch (failure) {
      if (mounted.current && !request.signal.aborted)
        setLoadError(failure instanceof Error ? failure.message : 'Не удалось прочитать настройки');
    } finally {
      if (loading.current === request) loading.current = null;
    }
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 2000);
    return () => {
      mounted.current = false;
      loading.current?.abort();
      loading.current = null;
      window.clearInterval(timer);
    };
  }, []);

  /** @brief Выполняет одну операцию привязки и принимает настройки только после ответа сервера. */
  async function mutate(path: string, body: unknown, success: string) {
    if (pending.current) return;
    pending.current = true;
    loading.current?.abort();
    loading.current = null;
    let conflict = false;
    setBusy(true);
    setError('');
    setLoadError('');
    setNotice('');
    try {
      const next = await api<HubCloudView>(path, { method: 'POST', ...jsonBody(body) });
      if (!mounted.current) return;
      setView(next);
      setEndpoint(next.config.url);
      setName(next.config.name);
      setCode('');
      dirty.current = false;
      setNotice(success);
    } catch (failure) {
      conflict = failure instanceof ApiError && failure.status === 409;
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : 'Операция не подтверждена');
    } finally {
      pending.current = false;
      if (mounted.current) {
        setBusy(false);
        if (conflict) void load();
      }
    }
  }

  const state = view?.status.state || 'disabled';
  const labels = {
    disabled: 'Облако выключено',
    connecting: 'Подключаемся',
    online: 'На связи',
    error: 'Нет связи',
  };

  return (
    <section class="cloud-settings" data-cloud-settings>
      <article class="panel cloud-hero">
        <span class="cloud-orbit">
          <Icon name="cloud" />
        </span>
        <div>
          <span class="eyebrow">Ваш дом — откуда удобно</span>
          <h2>Облачная панель FCPLCn</h2>
          <p>
            Хаб сам устанавливает защищённое соединение с вашим сервером. Локальные сценарии и PLC
            работают независимо от интернета.
          </p>
        </div>
        <span class={`cloud-state ${state}`}>
          <i />
          {labels[state]}
        </span>
      </article>
      {error || loadError ? (
        <div class="notice error" role="alert">
          <Icon name="alarm" />
          <span>{loadError || error}</span>
          <button
            class="text-button"
            type="button"
            onClick={() => {
              setError('');
              void load();
            }}
          >
            Обновить
          </button>
        </div>
      ) : null}
      {notice ? (
        <div class="notice success" role="status">
          <Icon name="check" />
          <span>{notice}</span>
        </div>
      ) : null}
      <div class="cloud-settings-grid">
        <form
          class="panel cloud-card"
          onSubmit={(event) => {
            event.preventDefault();
            let url: string;
            try {
              const { target, port: explicitPort } = parseAddress(address);
              const httpsPort = Number(explicitPort ?? portValue);
              if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535)
                throw new Error();
              target.port = String(httpsPort);
              url = target.origin;
            } catch {
              setError('Укажите IP-адрес или DNS-имя облака и корректный порт.');
              return;
            }
            void mutate(
              '/cloud/pair',
              { url, code: code.trim(), name: name.trim() },
              'Хаб привязан. Ожидаем защищённое соединение с облаком.',
            );
          }}
        >
          <h2>
            <Icon name="link" />
            Привязать хаб
          </h2>
          <p>Создайте дом в облачной панели, получите одноразовый код и введите его здесь.</p>
          <div class="cloud-endpoint">
            <label>
              Адрес облака
              <input
                placeholder="IP-адрес или DNS-имя"
                value={address}
                onInput={(event) => {
                  dirty.current = true;
                  setAddress(event.currentTarget.value);
                }}
                onBlur={(event) => {
                  try {
                    const { target, port: explicitPort } = parseAddress(event.currentTarget.value);
                    if (explicitPort) {
                      setAddress(editableAddress(target));
                      setPort(explicitPort);
                    }
                  } catch {} // Leave incomplete addresses editable until submission.
                }}
                maxLength={512}
                required
                disabled={busy}
              />
            </label>
            <label>
              Порт HTTPS
              <input
                type="number"
                min={1}
                max={65535}
                inputMode="numeric"
                value={portValue}
                onInput={(event) => {
                  dirty.current = true;
                  setPort(event.currentTarget.value);
                }}
                required
                disabled={busy}
              />
            </label>
          </div>
          <label>
            Название хаба
            <input
              placeholder="Например, Дом"
              value={name}
              onInput={(event) => {
                dirty.current = true;
                setName(event.currentTarget.value);
              }}
              maxLength={64}
              disabled={busy}
            />
          </label>
          <label>
            Код привязки
            <input
              autoComplete="off"
              placeholder="Одноразовый код из облака"
              value={code}
              onInput={(event) => setCode(event.currentTarget.value)}
              maxLength={128}
              required
              disabled={busy}
            />
          </label>
          <button class="button" disabled={busy || !address.trim() || !code.trim()}>
            <Icon name={busy ? 'refresh' : 'cloud'} />
            {busy ? 'Подключаем…' : 'Привязать к облаку'}
          </button>
          <p class="cloud-hint">
            Ключи подключения сохраняются на хабе и не показываются в браузере.
          </p>
        </form>
        <article class="panel cloud-card">
          <h2>
            <Icon name="activity" />
            Состояние подключения
          </h2>
          <dl class="cloud-diagnostics">
            <div>
              <dt>Привязка</dt>
              <dd>{view?.config.paired ? 'Хаб зарегистрирован' : 'Не настроена'}</dd>
            </div>
            <div>
              <dt>Облако</dt>
              <dd>{view?.config.url || '—'}</dd>
            </div>
            <div>
              <dt>Хаб</dt>
              <dd>{view?.config.name || '—'}</dd>
            </div>
            <div>
              <dt>Последнее подключение</dt>
              <dd>{date(view?.status.lastConnectedAt || null)}</dd>
            </div>
            <div>
              <dt>Передача состояний</dt>
              <dd>{date(view?.status.lastPublishedAt || null)}</dd>
            </div>
          </dl>
          {view?.status.error ? (
            <p class="inline-error" role="status">
              {view.status.error}
            </p>
          ) : null}
          {view?.config.paired ? (
            <>
              <button
                class="button secondary"
                disabled={busy}
                onClick={() =>
                  void mutate(
                    '/cloud',
                    { baseRevision: view.config.revision, enabled: !view.config.enabled },
                    view.config.enabled
                      ? 'Подключение к облаку выключено.'
                      : 'Подключение к облаку включено.',
                  )
                }
              >
                <Icon name="power" />
                {view.config.enabled ? 'Выключить подключение' : 'Включить подключение'}
              </button>
              <button
                class="button cloud-disconnect"
                disabled={busy}
                onClick={() => {
                  const { revision: baseRevision, hubId } = view.config;
                  if (
                    window.confirm(
                      'Удалить привязку этого хаба к облаку? Локальные настройки и устройства сохранятся.',
                    )
                  )
                    void mutate(
                      '/cloud/disconnect',
                      { baseRevision, hubId },
                      'Облачная привязка удалена. Локальная работа продолжается.',
                    );
                }}
              >
                <Icon name="trash" />
                Удалить привязку
              </button>
            </>
          ) : (
            <p>
              Проброс портов на домашнем роутере не требуется. После привязки пользователи входят в
              облачную панель, а PLC остаются в локальной сети.
            </p>
          )}
        </article>
      </div>
    </section>
  );
}
