/**
 * @file discovery.tsx
 * @brief Поиск ONVIF-камер из локальной сети хаба по явному запросу владельца.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  CameraDiscoveryCandidate,
  CameraDiscoveryResult,
} from '../../../../shared/cameras.js';
import { api, jsonBody } from '../../api';
import { Icon } from '../../icons';
import { portal } from '../../portal';

/** @brief Предлагает найденные хабом ONVIF-камеры для добавления. */
export function CameraDiscovery({
  choose,
}: {
  choose: (camera: CameraDiscoveryCandidate) => void;
}) {
  const [address, setAddress] = useState('');
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CameraDiscoveryResult | null>(null);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  /** @brief Запрашивает поиск камер в локальной сети хаба. */
  async function search() {
    if (request.current) return;
    const scan = new AbortController();
    request.current = scan;
    setBusy(true);
    setResult(null);
    setError('');
    try {
      const found = await api<CameraDiscoveryResult>('/cameras/discover', {
        method: 'POST',
        signal: scan.signal,
        ...jsonBody({
          ...(address.trim() && { address: address.trim() }),
          ...(port && { onvifPort: Number(port) }),
        }),
      });
      if (!scan.signal.aborted) setResult(found);
    } catch (reason) {
      if (!scan.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Не удалось найти камеры.');
    } finally {
      request.current = null;
      if (!scan.signal.aborted) setBusy(false);
    }
  }

  return (
    <article class="panel camera-card camera-add-card" data-camera-discovery>
      <h2>Поиск камер ONVIF</h2>
      <form
        class="camera-discovery-form"
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <div class="camera-fields">
          <label>
            Локальный IPv4 хаба
            <input
              data-camera-discover-field="address"
              placeholder={portal ? '192.168.1.10' : 'Определить автоматически'}
              maxlength={15}
              autocomplete="off"
              spellcheck={false}
              value={address}
              disabled={busy}
              onInput={(event) => setAddress(event.currentTarget.value)}
            />
          </label>
          <label>
            Порт ONVIF
            <input
              data-camera-discover-field="onvifPort"
              type="number"
              min={1}
              max={65535}
              placeholder="80"
              value={port}
              disabled={busy}
              onInput={(event) => setPort(event.currentTarget.value)}
            />
          </label>
        </div>
        {portal && (
          <p class="camera-form-hint">
            Укажите локальный IPv4 хаба, если к нему ещё не добавлены камеры.
          </p>
        )}
        <button type="submit" class="button" disabled={busy} data-camera-discover-run>
          <Icon name="search" />
          {busy ? 'Ищем камеры…' : 'Начать поиск'}
        </button>
      </form>
      {error && (
        <p class="camera-error" role="alert">
          {error}
        </p>
      )}
      {result && (
        <div class="camera-discovery-results">
          {result.subnet && <p class="camera-form-hint">Подсеть {result.subnet}</p>}
          {result.cameras.length ? (
            <ul aria-label="Найденные камеры">
              {result.cameras.map((camera) => (
                <li key={`${camera.host}:${camera.onvifPort}`} data-camera-discovered={camera.host}>
                  <div>
                    <strong>{camera.name}</strong>
                    <span>
                      {camera.host}:{camera.onvifPort}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="button secondary small"
                    aria-label={`Добавить камеру ${camera.name}, ${camera.host}`}
                    onClick={() => choose(camera)}
                  >
                    Добавить
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p class="camera-form-hint" role="status">
              {result.address
                ? 'Камеры ONVIF не найдены.'
                : 'Введите локальный IPv4 хаба для поиска.'}
            </p>
          )}
        </div>
      )}
    </article>
  );
}
