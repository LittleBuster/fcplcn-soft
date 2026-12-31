/**
 * @file details.tsx
 * @brief Содержимое копии, сопоставление диска и проверка связи после восстановления.
 */
import { useEffect, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../../shared/types.js';
import type { HubCloudView } from '../../../../shared/cloud.js';
import { api } from '../../api';
import { deviceName } from '../../model';
import { Icon } from '../../icons';
import type { ArchivePreview, BackupStatus } from './archive';

/** @brief Форматирует дату создания резервной копии. */
function date(value?: string) {
  return value ? new Date(value).toLocaleString('ru-RU') : '—';
}

/** @brief Подбирает единицы измерения размера архива. */
export function size(bytes: number) {
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    unit++;
    bytes /= 1024;
  }
  return (Math.ceil(bytes * 100) / 100).toLocaleString('ru-RU') + ' ' + units[unit];
}

/** @brief Показывает сведения о составе выбранной резервной копии. */
export function ArchiveDetails({ copy }: { copy: ArchivePreview }) {
  const history =
    copy.historyFrom || copy.historyTo
      ? [copy.historyFrom, copy.historyTo].map(date).join(' — ')
      : 'Нет записей';
  return (
    <article class="panel backup-card" data-backup-preview>
      <h2>
        <Icon name="check" /> Архив проверен
      </h2>
      <div class="backup-counts">
        {[
          ['ПЛК', copy.plcs],
          ['Камер', copy.cameras],
          ['Экранов', copy.screens],
          ['Сценариев', copy.scenes],
        ].map(([label, count]) => (
          <span key={label}>
            <strong>{count}</strong>
            {label}
          </span>
        ))}
      </div>
      <dl class="backup-facts">
        <dt>Дата копии</dt>
        <dd>{date(copy.createdAt)}</dd>
        <dt>Версия хаба</dt>
        <dd>{copy.version}</dd>
        <dt>История</dt>
        <dd>{history}</dd>
        <dt>Нужно на диске</dt>
        <dd>{size(copy.requiredBytes)}</dd>
        <dt>Сервер MQTT</dt>
        <dd>
          {copy.mqttHost || 'Адрес не указан'} · порт {copy.mqttPort}
        </dd>
        <dt>Облако</dt>
        <dd>{copy.cloud ? 'Есть привязка' : 'Без привязки'}</dd>
        <dt>Путь в копии</dt>
        <dd>{copy.recordingsPath || 'Не задан'}</dd>
      </dl>
      <p>
        Чтобы ПЛК подключились автоматически, сохраните прежний адрес и порт MQTT или обновите их на
        контроллерах.
      </p>
    </article>
  );
}

/** @brief Выводит путь к видеозаписям для проверки перед восстановлением. */
export function VideoPath({ status }: { status: BackupStatus }) {
  return (
    <div class="backup-disk">
      <strong>
        <Icon name="camera" /> Диск видеозаписи
      </strong>
      <code>{status.recordingsPath || 'Путь не указан'}</code>
      <p class={status.recordingsReady ? 'backup-ok' : 'backup-warning'}>
        {status.recordingsReady ? 'Каталог доступен' : 'Каталог недоступен'}
      </p>
      <p>
        Видеофайлы хранятся отдельно. Путь к диску на этом компьютере задаётся в установщике хаба.
      </p>
    </div>
  );
}

const cloudStates = {
  online: 'На связи',
  disabled: 'Отключено',
  connecting: 'Подключение…',
  error: 'Нет связи',
};

/** @brief Сопоставляет состояние восстановленного хаба со сведениями о подключениях. */
export function RestoredStatus({
  status,
  snapshot,
  paused,
  onCloud,
}: {
  status: BackupStatus;
  snapshot?: HubSnapshot | null;
  paused: boolean;
  onCloud: () => void;
}) {
  const [cloud, setCloud] = useState<HubCloudView['status']['state']>();
  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    /** @brief Обновляет сведения о связи с облаком, пока страница открыта. */
    async function check() {
      if (!document.hidden) {
        const view = await api<HubCloudView>('/cloud', { signal }).catch(() => null);
        if (!signal.aborted) setCloud(view?.status?.state);
      }
      if (!signal.aborted) timer = window.setTimeout(check, 5000);
    }
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [paused]);
  return (
    <article class="panel backup-card" data-backup-restored>
      <h2>
        <Icon name="check" /> Хаб восстановлен {date(status.restoredAt)}
      </h2>
      <dl class="backup-facts">
        <dt>Облако</dt>
        <dd class={cloud === 'online' ? 'backup-ok' : cloud === 'error' ? 'backup-warning' : ''}>
          {cloud ? cloudStates[cloud] : 'Нет данных'}
        </dd>
        <dt>Видеозапись</dt>
        <dd>
          {status.recordingsPaused
            ? 'Приостановлена'
            : status.recordingsReady
              ? 'Диск доступен'
              : 'Проверьте диск'}
        </dd>
        {!snapshot?.devices.length ? (
          <>
            <dt>ПЛК</dt>
            <dd>{snapshot ? 'Нет контроллеров' : 'Ожидание данных'}</dd>
          </>
        ) : (
          snapshot.devices.map((device) => {
            const online = snapshot.broker.connected && device.online && device.status === 'online';
            return (
              <div key={device.id}>
                <dt>{deviceName(device)}</dt>
                <dd class={online ? 'backup-ok' : 'backup-warning'}>
                  {online ? 'На связи' : 'Нет связи'}
                </dd>
              </div>
            );
          })
        )}
      </dl>
      {cloud === 'error' && (
        <>
          <p>
            Проверьте соединение с облаком. Если доступ к дому отозван, создайте новую привязку.
          </p>
          <button type="button" class="button secondary" onClick={onCloud}>
            <Icon name="cloud" /> Настроить подключение к облаку
          </button>
        </>
      )}
    </article>
  );
}
