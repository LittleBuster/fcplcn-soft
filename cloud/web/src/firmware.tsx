/**
 * @file firmware.tsx
 * @brief Загрузка прошивки владельцем дома и наблюдение за установкой через хаб.
 * @description Браузер передаёт файл в облако; установку и проверку запуска выполняют хаб и PLC.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../hub/shared/types.js';
import { useConfirmAction } from '../../../hub/web/src/hooks/use-confirm-action';
import { api, APIError } from './api';
import './firmware.css';

/** Состояние одного задания установки, подтверждаемое хабом. */
interface Job {
  id: string;
  deviceId: string;
  state: string;
  progress: number;
  transferred: number;
  size: number;
  version: string;
  error: string | null;
}
/** Метаданные файла, уже принятого и проверенного облачным хранилищем. */
interface Artifact {
  id: string;
  size: number;
  sha256: string;
  version: string;
}

/** Дом и CSRF-токен текущего владельца, необходимые для загрузки файла. */
interface CloudFirmwarePanelProps {
  homeId: string;
  csrfToken: string | null;
  /** Home keeps its authenticated transport in Electron's main process. */
  upload?: (
    file: File,
    progress: (percent: number) => void,
    signal: AbortSignal,
  ) => Promise<Artifact>;
  initialDeviceId?: string;
}

/** Завершённые задания больше не блокируют запуск следующего обновления. */
const terminal = (job: Job) => ['completed', 'failed', 'unknown'].includes(job.state);

/** В одном доме у разных контроллеров могут совпадать имена. */
const deviceLabel = (id: string, name?: string) => (name && name !== id ? `${name} (${id})` : id);

/** Подписи этапов: приём файла и подтверждённый запуск PLC показываются раздельно. */
const phases: Record<string, string> = {
  downloading: 'Хаб загружает файл из облака',
  uploading: 'Передача приложения в PLC',
  verifying: 'Проверка приложения на PLC',
  restarting: 'Перезапуск и проверка нового образа',
  completed: 'Новая прошивка запущена',
  failed: 'Обновление остановлено',
  unknown: 'Результат требует проверки',
};

/** Показывает выбор PLC, загрузку бинарника и фактический результат установки. */
export function CloudFirmwarePanel({
  homeId,
  csrfToken,
  upload,
  initialDeviceId = '',
}: CloudFirmwarePanelProps) {
  const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);
  const [deviceId, setDevice] = useState(initialDeviceId);
  const [file, setFile] = useState<File | null>(null);
  const [submission, setSubmission] = useState<'upload' | 'install' | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [lostJob, setLostJob] = useState(false);
  const [checkingActive, setCheckingActive] = useState(false);
  const [loading, setLoading] = useState(false);

  // Refs сохраняют текущую операцию между рендерами и защищают от ответа после ухода.
  const alive = useRef(true);
  const transfer = useRef<{ abort(): void } | null>(null);
  const jobId = useRef('');
  const polling = useRef<AbortController | null>(null);
  const submitting = submission !== null;
  const submittingRef = useRef(false);
  submittingRef.current = submitting;

  const key = 'fcplcn-cloud-firmware:' + homeId;

  /** @brief Persist only jobs that still need to be followed after a reload. */
  const track = (current: Job | null) => {
    setJob(current);
    jobId.current = current && !terminal(current) ? current.id : '';
    if (jobId.current) sessionStorage.setItem(key, jobId.current);
    else sessionStorage.removeItem(key);
  };

  /** Читает состояния PLC и задания без параллельных опросов и повторной отправки файла. */
  const refresh = async () => {
    if (polling.current || submittingRef.current) return;
    const request = new AbortController();
    polling.current = request;
    const { signal } = request;
    setLoading(true);
    try {
      const state = await api<HubSnapshot>(
        '/homes/' + homeId + '/hub/overview',
        undefined,
        'GET',
        signal,
      );
      if (signal.aborted) return;
      setSnapshot(state);
      const status = (id: string) =>
        api<{ job: Job | null }>(
          '/homes/' + homeId + '/firmware/jobs/' + id,
          undefined,
          'GET',
          signal,
        );
      const id = jobId.current;
      const response = await status(id || 'active').catch((failure) => {
        if (signal.aborted || !id || !(failure instanceof APIError) || failure.status !== 404)
          throw failure;
        // The hub keeps jobs in RAM. A restart loses the outcome, not necessarily the update.
        track(null);
        setLostJob(true);
        setCheckingActive(true);
        return status('active');
      });
      if (signal.aborted) return;
      setStatusError('');
      setCheckingActive(false);
      if (response.job) track(response.job);
    } catch (failure) {
      if (!signal.aborted)
        setStatusError(failure instanceof Error ? failure.message : 'Нет связи с хабом');
    } finally {
      if (polling.current === request) {
        polling.current = null;
        if (alive.current) setLoading(false);
      }
    }
  };

  // После возврата на страницу восстанавливается только наблюдение за заданием, не установка.
  useEffect(() => {
    alive.current = true;
    jobId.current = sessionStorage.getItem(key) || '';
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 1500);
    return () => {
      alive.current = false;
      clearInterval(timer);
      polling.current?.abort();
      polling.current = null;
      transfer.current?.abort();
    };
  }, [homeId]);

  const active = submitting || checkingActive || Boolean(job && !terminal(job));
  const devices = snapshot?.devices || [];
  const selected = devices.find((device) => device.id === deviceId);
  // The hub reports one active installation for the entire home, even on another PLC.
  const jobDevice = job && devices.find((device) => device.id === job.deviceId);
  const jobLabel = job && deviceLabel(job.deviceId, jobDevice?.name);
  const ready = selected?.online && selected.bootId && selected.management?.supported;
  const confirmInstall = useConfirmAction(
    homeId,
    deviceId,
    selected?.name,
    selected?.bootId,
    selected?.connectionGeneration,
    file,
    ready,
    active,
    csrfToken,
  );

  /**
   * Загружает файл один раз; XHR нужен для прогресса передачи и явной отмены.
   * @param selected Бинарник приложения, выбранный пользователем.
   * @returns Метаданные облачного артефакта для отдельного запроса установки.
   */
  const stage = (selected: File) => {
    if (upload) {
      const request = new AbortController();
      transfer.current = request;
      return upload(selected, setUploadProgress, request.signal);
    }
    return new Promise<Artifact>((resolve, reject) => {
      const request = new XMLHttpRequest();
      transfer.current = request;
      request.open('POST', '/api/v1/homes/' + homeId + '/firmware');
      request.withCredentials = true;
      request.timeout = 125000;
      request.setRequestHeader('Content-Type', 'application/octet-stream');
      request.setRequestHeader('X-FCPLCN-CSRF', csrfToken || '');
      request.upload.onprogress = (event) => {
        if (alive.current && event.lengthComputable)
          setUploadProgress(Math.floor((event.loaded / event.total) * 100));
      };
      request.onload = () => {
        let data: Artifact & { error?: string };
        try {
          data = JSON.parse(request.responseText);
        } catch {
          reject(new Error('Облако не подтвердило файл'));
          return;
        }
        if (request.status === 401) window.dispatchEvent(new Event('fcplcn:session-ended'));
        if (request.status < 200 || request.status >= 300)
          reject(new APIError(data.error || 'Файл не принят', request.status));
        else resolve(data);
      };
      request.onerror = () => reject(new Error('Передача файла в облако прервана'));
      request.ontimeout = () => reject(new Error('Истёк срок загрузки файла'));
      request.onabort = () => reject(new Error('Загрузка файла отменена'));
      request.send(selected);
    });
  };

  return (
    <section class="cloud-firmware panel" data-cloud-firmware>
      <div class="cloud-firmware-heading">
        <svg viewBox="0 0 32 32" aria-hidden="true">
          <rect x="8" y="8" width="16" height="16" rx="4" />
          <path d="M12 2v6m8-6v6M12 24v6m8-6v6M2 12h6m-6 8h6m16-8h6m-6 8h6M16 11v10m-4-4 4 4 4-4" />
        </svg>
        <div>
          <h2>Прошивка PLC</h2>
          <p>Файл загружается в облако, хаб проверяет и передаёт его контроллеру.</p>
        </div>
      </div>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (active || !file || !ready || (!upload && !csrfToken)) return;
          if (!/\.bin$/i.test(file.name) || file.size < 288 || file.size > 6 * 1024 * 1024) {
            setError('Выберите бинарник приложения FCPLCn.bin размером до 6 МБ');
            return;
          }
          if (
            !(await confirmInstall(
              `Обновить PLC «${deviceLabel(deviceId, selected.name)}»? После проверки файла он перезагрузится. Сохранённые настройки останутся.`,
              'Обновить PLC',
              true,
            ))
          )
            return;
          polling.current?.abort();
          submittingRef.current = true;
          setSubmission('upload');
          setUploadProgress(0);
          setError('');
          setStatusError('');
          setLostJob(false);
          track(null);
          try {
            const artifact = await stage(file);
            if (!alive.current) return;
            // После передачи файла отмена загрузки уже не может остановить установку.
            transfer.current = null;
            setSubmission('install');
            const result = await api<{ job: Job }>(
              '/homes/' + homeId + '/firmware/' + artifact.id + '/install',
              {
                deviceId,
                expectedBootId: selected.bootId,
                expectedConnectionGeneration: selected.connectionGeneration,
              },
            );
            if (!alive.current) return;
            track(result.job);
          } catch (failure) {
            if (alive.current)
              setError(failure instanceof Error ? failure.message : 'Обновление не принято');
          } finally {
            if (alive.current) setSubmission(null);
            transfer.current = null;
          }
        }}
      >
        <div class="cloud-firmware-fields">
          <label>
            Контроллер
            <select
              value={deviceId}
              disabled={active}
              required
              onChange={(event) => {
                setDevice(event.currentTarget.value);
                if (job && terminal(job)) setJob(null);
                setError('');
                setLostJob(false);
              }}
            >
              <option value="">Выберите PLC</option>
              {devices.map((device) => (
                <option
                  key={device.id}
                  value={device.id}
                  disabled={!device.online || !device.management?.supported}
                >
                  {deviceLabel(device.id, device.name)}
                  {device.online ? '' : ' · нет связи'}
                </option>
              ))}
            </select>
          </label>
          <label>
            Файл приложения
            <input
              type="file"
              accept=".bin,application/octet-stream"
              disabled={active}
              onChange={(event) => setFile(event.currentTarget.files?.[0] || null)}
            />
          </label>
        </div>
        <p class="cloud-firmware-hint">
          Используйте FCPLCn.bin для ESP32-S3. На время перезапуска управление этим PLC прервётся;
          конфигурация и состояния сохранятся.
        </p>
        {submitting || job ? (
          <div class="cloud-firmware-progress" role="status">
            {jobLabel ? <strong>{jobLabel}</strong> : null}
            <progress
              max="100"
              value={
                submission === 'install'
                  ? undefined
                  : submitting
                    ? uploadProgress
                    : job?.progress || 0
              }
            />
            <strong>
              {submission === 'upload'
                ? `Загрузка в облако: ${uploadProgress}%`
                : submission === 'install'
                  ? 'Команда установки отправлена. Ждём ответа хаба.'
                  : phases[job?.state || ''] || 'Проверка задания'}
            </strong>
            {job?.version ? <span>Версия {job.version}</span> : null}
          </div>
        ) : null}
        {lostJob ? (
          <div class="notice error" role="alert">
            Результат обновления неизвестен. Хаб потерял предыдущее задание. Проверьте версию
            прошивки на PLC.
          </div>
        ) : null}
        {error || statusError || job?.error ? (
          <div class="notice error" role="alert">
            {error || statusError || job?.error}
          </div>
        ) : null}
        {job?.state === 'completed' ? (
          <div class="notice success">
            ПЛК «{jobLabel}» подтвердил новый образ и загрузочный раздел.
          </div>
        ) : null}
        <div class="cloud-firmware-actions">
          <button class="button" disabled={active || !file || !ready}>
            Загрузить и обновить
          </button>
          {submission === 'upload' ? (
            <button
              type="button"
              class="button secondary"
              onClick={() => transfer.current?.abort()}
            >
              Отменить загрузку
            </button>
          ) : null}
          <button
            type="button"
            class="button secondary"
            disabled={loading || submitting}
            onClick={() => void refresh()}
          >
            Проверить статус
          </button>
        </div>
      </form>
    </section>
  );
}
