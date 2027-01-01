/**
 * @file new-devices.tsx
 * @brief Поиск ещё не подключённых PLC и подтверждение доступа к ним.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { DiscoveredPlc, PlcNetwork, PlcScanResult } from '../../../shared/plc-discovery.js';
import type { DeviceView } from '../../../shared/types.js';
import { api, ApiError, jsonBody } from '../api';
import { PlcBoardIllustration, plcBoardLabel } from '../board-illustration';
import { Empty } from '../components';
import { useHistoryDialog } from '../hooks/use-history-dialog';
import { Icon } from '../icons';
import { portal } from '../portal';
import './new-devices.css';

interface PairingDialogProps {
  device: DiscoveredPlc;
  onCancel: () => void;
  onAccepted: (deviceId: string) => void;
}

/** @brief Показывает модель обнаруженного контроллера. */
function BoardModel({ device }: { device: DiscoveredPlc }) {
  const model = device.boardName || plcBoardLabel(device.boardId);
  return (
    <p class={model ? 'new-device-model' : 'new-device-model unknown'}>
      {model || 'Модель платы не передана'}
    </p>
  );
}

/** @brief Запрашивает привязку найденного ПЛК по его адресу и идентификатору. */
function requestPairing(
  { ip, deviceId }: DiscoveredPlc,
  signal: AbortSignal,
  credentials?: { username: string; password: string },
) {
  return api<{ deviceId: string }>('/plc-discovery/add', {
    method: 'POST',
    ...jsonBody({ ip, deviceId, ...credentials }),
    signal,
  });
}

/** @brief Запрашивает данные локального входа для привязки выбранного ПЛК. */
function PairingDialog({ device, onCancel, onAccepted }: PairingDialogProps) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const submission = useRef<AbortController | null>(null);
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useHistoryDialog(dialog);
  useEffect(() => () => submission.current?.abort(), []);

  /** @brief Подтверждает подключение найденного ПЛК и блокирует повторную отправку. */
  async function add() {
    if (submission.current || !username.trim()) return;
    const request = new AbortController();
    submission.current = request;
    setBusy(true);
    setError('');
    setPassword('');
    try {
      const result = await requestPairing(device, request.signal, {
        username: username.trim(),
        password,
      });
      if (!request.signal.aborted) onAccepted(result.deviceId);
    } catch (failure) {
      if (!request.signal.aborted)
        setError(failure instanceof Error ? failure.message : 'Не удалось подключить PLC.');
    } finally {
      submission.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      class="new-device-dialog"
      aria-labelledby={title}
      onClose={onCancel}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <h2 id={title}>Подключить {device.name || 'PLC'}</h2>
        <div class="new-device-heading">
          <BoardModel device={device} />
          <p class="new-device-identity">
            <code>{device.deviceId}</code> · <code>{device.ip}</code>
          </p>
        </div>
        <p>
          {portal
            ? 'Введите логин и пароль веб-панели ПЛК. Облако передаст их хабу для подключения.'
            : 'Для этого PLC нужны данные входа в его веб-панель. Введите их здесь.'}
        </p>
        <label>
          Логин PLC
          <input
            value={username}
            required
            maxLength={128}
            autoComplete="off"
            autoCapitalize="none"
            spellcheck={false}
            disabled={busy}
            onInput={(event) => setUsername(event.currentTarget.value)}
          />
        </label>
        <label>
          Пароль PLC
          <input
            type="password"
            value={password}
            maxLength={128}
            autoComplete="off"
            disabled={busy}
            onInput={(event) => setPassword(event.currentTarget.value)}
          />
        </label>
        <p class="new-devices-note">Если пароль веб-панели PLC пустой, оставьте поле пустым.</p>
        {error && (
          <p class="inline-error" role="alert">
            {error}
          </p>
        )}
        <div class="new-devices-actions">
          <button type="submit" class="button" disabled={busy || !username.trim()}>
            <Icon name={busy ? 'refresh' : 'link'} />
            {busy ? 'Подключаем…' : 'Подключить PLC'}
          </button>
          <button
            type="button"
            class="button secondary"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            Отмена
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** @brief Координирует поиск, привязку и ожидание первого подключения ПЛК. */
export function NewDevicesPage({
  devices,
  scanOnOpen,
  refreshOverview,
  onConnected,
}: {
  devices: DeviceView[];
  scanOnOpen: boolean;
  refreshOverview: () => Promise<void>;
  onConnected: () => void;
}) {
  const lastAddress = useRef('');
  const activeScan = useRef<AbortController | null>(null);
  const activeAdd = useRef<AbortController | null>(null);
  const [address, setAddress] = useState('');
  const [scan, setScan] = useState<PlcScanResult | null>(null);
  const [started, setStarted] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState<DiscoveredPlc | null>(null);
  const [selected, setSelected] = useState<DiscoveredPlc | null>(null);
  const [pending, setPending] = useState<DiscoveredPlc | null>(null);
  const [waitExpired, setWaitExpired] = useState(false);

  /** @brief Обновляет результаты поиска ПЛК в локальной сети. */
  async function search(target: string) {
    if (activeScan.current || activeAdd.current) return;
    const request = new AbortController();
    activeScan.current = request;
    lastAddress.current = target;
    setStarted(true);
    setSearching(true);
    setError('');
    try {
      if (portal) {
        // Только хаб знает свой адрес в локальной сети. При повторном поиске он мог измениться.
        setScan(null);
        const network = await api<PlcNetwork>('/plc-discovery/network', { signal: request.signal });
        if (request.signal.aborted) return;
        if (!network?.address || !network.subnet) {
          setError('Хаб не определил свою подсеть. Проверьте подключение хаба к локальной сети.');
          return;
        }
        setScan({ ...network, devices: [] });
      }
      const result = await api<PlcScanResult>('/plc-discovery/scan', {
        method: 'POST',
        ...jsonBody(!portal && target ? { address: target } : {}),
        signal: request.signal,
      });
      if (!request.signal.aborted) {
        setScan(result);
        const detected = result.address;
        if (!portal && detected) setAddress((current) => current || detected);
      }
    } catch (failure) {
      if (!request.signal.aborted) {
        if (!portal) setScan(null);
        if (portal && failure instanceof ApiError && [404, 504].includes(failure.status))
          setError('Поиск недоступен. Проверьте связь с хабом и обновите хаб и облако.');
        else setError(failure instanceof Error ? failure.message : 'Не удалось найти PLC.');
      }
    } finally {
      activeScan.current = null;
      if (!request.signal.aborted) setSearching(false);
    }
  }

  /** @brief Ожидает подтверждения связи с новым ПЛК после привязки. */
  function waitForConnection(device: DiscoveredPlc, deviceId: string) {
    setWaitExpired(false);
    setPending({ ...device, deviceId });
    setSelected(null);
    void refreshOverview();
  }

  /** @brief Запрашивает привязку и при необходимости открывает форму локального входа. */
  async function add(device: DiscoveredPlc) {
    if (activeAdd.current || activeScan.current) return;
    const request = new AbortController();
    activeAdd.current = request;
    setAdding(device);
    setError('');
    try {
      const result = await requestPairing(device, request.signal);
      if (!request.signal.aborted) waitForConnection(device, result.deviceId);
    } catch (failure) {
      if (!request.signal.aborted) {
        if (failure instanceof ApiError && failure.status === (portal ? 422 : 403))
          setSelected(device);
        else setError(failure instanceof Error ? failure.message : 'Не удалось подключить PLC.');
      }
    } finally {
      activeAdd.current = null;
      if (!request.signal.aborted) setAdding(null);
    }
  }

  useEffect(() => {
    if (scanOnOpen && !started) void search('');
  }, [scanOnOpen, started]);

  useEffect(() => {
    return () => {
      activeScan.current?.abort();
      activeAdd.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (portal || !started || adding || selected || pending) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void search(lastAddress.current);
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [started, adding, selected, pending]);

  useEffect(() => {
    if (pending && devices.some((device) => device.id === pending.deviceId && device.online))
      onConnected();
  }, [devices, pending, onConnected]);

  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setWaitExpired(true), 30_000);
    return () => window.clearTimeout(timer);
  }, [pending]);

  const discovered = scan?.devices.filter(
    (candidate) => !devices.some((device) => device.id === candidate.deviceId),
  );

  return (
    <section class="new-devices-page" aria-label="Поиск PLC">
      {portal ? (
        <div class="plc-search-network">
          <div>
            IP хаба
            <code>{scan?.address || '—'}</code>
          </div>
          <div>
            Подсеть
            <code>{scan?.subnet || '—'}</code>
          </div>
          <button
            type="button"
            class="button secondary small"
            disabled={searching || Boolean(adding || pending)}
            onClick={() => void search('')}
          >
            <Icon name="refresh" />
            Повторить поиск
          </button>
        </div>
      ) : (
        <form
          class="panel new-devices-search"
          onSubmit={(event) => {
            event.preventDefault();
            void search(address.trim());
          }}
        >
          <label>
            IP хаба в локальной сети
            <input
              value={address}
              maxLength={15}
              placeholder="192.168.1.10"
              autoComplete="off"
              spellcheck={false}
              disabled={Boolean(adding || pending)}
              onInput={(event) => setAddress(event.currentTarget.value)}
            />
          </label>
          <button type="submit" class="button" disabled={searching || Boolean(adding || pending)}>
            <Icon name={searching ? 'refresh' : 'search'} />
            {searching ? 'Ищем PLC…' : 'Искать PLC'}
          </button>
          {!started && (
            <p class="new-devices-note">
              Нажмите «Искать PLC». Оставьте поле пустым, чтобы хаб сам определил адрес в локальной
              сети.
            </p>
          )}
          {scan?.subnet && (
            <p class="new-devices-note">
              Подсеть <code>{scan.subnet}</code>
            </p>
          )}
        </form>
      )}
      {error && (
        <p class="inline-error" role="alert">
          {error}
        </p>
      )}
      {pending ? (
        <div class="panel new-device-card">
          <div role="status">
            <div class="new-device-card-header">
              <Icon name="refresh" />
              <h2>Ждём подключения {pending.name || 'PLC'}</h2>
            </div>
            <p>
              Хаб ждёт подтверждения по MQTT. После выхода PLC на связь откроется раздел
              «Контроллеры».
            </p>
          </div>
          {waitExpired && (
            <button
              type="button"
              class="button secondary small"
              onClick={() => {
                setPending(null);
                void search(lastAddress.current);
              }}
            >
              Вернуться к поиску
            </button>
          )}
        </div>
      ) : discovered?.length ? (
        <div class="new-devices-list">
          {discovered.map((device) => (
            <article class="panel new-device-card" key={`${device.deviceId}/${device.ip}`}>
              <div class="new-device-picture">
                <PlcBoardIllustration boardId={device.boardId} />
              </div>
              <div class="new-device-heading">
                <h2>{device.name || 'PLC'}</h2>
                <BoardModel device={device} />
                <p class="new-device-identity">
                  <code>{device.deviceId}</code> · <code>{device.ip}</code>
                </p>
              </div>
              <button
                class="button small"
                disabled={searching || Boolean(adding)}
                onClick={() => void add(device)}
              >
                <Icon name={adding === device ? 'refresh' : 'link'} />
                {adding === device ? 'Подключаем…' : 'Добавить'}
              </button>
            </article>
          ))}
        </div>
      ) : searching ? (
        <div class="panel loading-panel" role="status">
          <Icon name="refresh" />
          <p>{portal && !scan ? 'Узнаём адрес хаба…' : 'Проверяем локальную сеть…'}</p>
        </div>
      ) : scan && !scan.address ? (
        <Empty
          icon="wifi"
          title={portal ? 'Хаб не определил свой IP' : 'Укажите локальный IP хаба'}
          detail={
            portal
              ? 'Проверьте подключение хаба к локальной сети и повторите поиск.'
              : 'Введите адрес хаба в той сети, где подключён PLC, и запустите поиск.'
          }
        />
      ) : scan && !error ? (
        <Empty
          icon="search"
          title="Новые PLC не найдены"
          detail="Проверьте питание PLC и его подключение к этой локальной сети."
        />
      ) : null}
      {selected && (
        <PairingDialog
          device={selected}
          onCancel={() => setSelected(null)}
          onAccepted={(deviceId) => waitForConnection(selected, deviceId)}
        />
      )}
    </section>
  );
}
