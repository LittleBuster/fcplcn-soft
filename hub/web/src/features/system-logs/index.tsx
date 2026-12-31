/**
 * @file index.tsx
 * @brief Просмотр технического журнала локального хаба или облачного сервера.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import './style.css';

const endpoint = '/system/logs';
interface LogTransport {
  get: <T>(path: string, signal: AbortSignal) => Promise<T>;
  download: (path: string) => Promise<void>;
}
interface LogFile {
  date: string;
  size: number;
}

/** @brief Переводит размер файла журнала в удобные единицы. */
function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' Б';
  const mb = bytes >= 1024 * 1024;
  return (
    (bytes / (mb ? 1024 * 1024 : 1024)).toLocaleString('ru-RU', {
      maximumFractionDigits: 1,
    }) + (mb ? ' МиБ' : ' КиБ')
  );
}

/** @brief Запрашивает журнал текущей панели без кэширования ответа. */
async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch('/api/v1' + path, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.any?.([signal, AbortSignal.timeout(15_000)]) ?? signal,
  });
  if (!response.ok) throw new Error('Журнал недоступен');
  return (path === endpoint ? await response.json() : await response.text()) as T;
}

/** @brief При смене даты удаляем предыдущий текст и отменяем запрос к старому файлу. */
function Preview({ path, get }: { path: string; get: LogTransport['get'] }) {
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);
  const output = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    get<string>(path, controller.signal)
      .then((result) => setText(result))
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [path, get]);

  useEffect(() => {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [text]);

  if (failed) return <p role="alert">Не удалось открыть журнал. Обновите список файлов.</p>;
  if (!text) return <p role="status">{text === undefined ? 'Открываем журнал…' : 'Файл пуст.'}</p>;
  return (
    <pre ref={output} tabIndex={0} role="region" aria-label="Содержимое журнала">
      {text}
    </pre>
  );
}

/** @brief Сопоставляет список доступных журналов с выбранным файлом. */
function LogFiles({ transport }: { transport?: LogTransport }) {
  const get = transport?.get ?? read;
  const [files, setFiles] = useState<LogFile[]>();
  const [downloading, setDownloading] = useState(false);
  const [date, setDate] = useState('');
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    get<{ files: LogFile[] }>(endpoint, controller.signal)
      .then(({ files }: { files: LogFile[] }) => {
        setFiles(files.filter((file) => /^\d{4}-\d{2}-\d{2}$/.test(file.date)));
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [revision, get]);

  const file = files?.find((entry) => entry.date === date) ?? files?.[0];
  const path = endpoint + '/' + file?.date;
  /** @brief Обновляет список журналов и сведения о выбранном файле. */
  function refresh() {
    setFailed(false);
    setFiles(undefined);
    setRevision((value) => value + 1);
  }

  return (
    <div class="system-log-files">
      <div class="system-log-actions">
        {file && (
          <select
            aria-label="Дата журнала (UTC)"
            value={file.date}
            onChange={(event) => setDate(event.currentTarget.value)}
          >
            {files?.map(({ date, size }) => (
              <option key={date} value={date}>
                {date.split('-').reverse().join('.')} · {fileSize(size)}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          class="button secondary"
          disabled={!files && !failed}
          onClick={refresh}
        >
          <LogIcon path="M20 8a9 9 0 1 0 1 8M20 2v6h-6" />
          Обновить
        </button>
        {file &&
          (transport ? (
            <button
              type="button"
              class="button"
              disabled={downloading}
              onClick={async () => {
                setDownloading(true);
                try {
                  await transport.download(path + '?download=1');
                } finally {
                  setDownloading(false);
                }
              }}
            >
              <LogIcon path="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" />
              {downloading ? 'Скачиваем…' : 'Скачать'}
            </button>
          ) : (
            <a class="button" href={'/api/v1' + path + '?download=1'} download={file.date + '.log'}>
              <LogIcon path="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" />
              Скачать
            </a>
          ))}
      </div>
      {failed ? (
        <p role="alert">Не удалось получить список журналов. Повторите попытку.</p>
      ) : file ? (
        <>
          {file.size > 128 * 1024 && (
            <p>Показаны последние 128 КиБ. При скачивании сохранится весь файл.</p>
          )}
          <Preview key={file.date} path={path} get={get} />
        </>
      ) : (
        <p role="status">{files ? 'Записей пока нет.' : 'Загружаем список файлов…'}</p>
      )}
    </div>
  );
}

/** @brief Рисует значок действия с файлом журнала по переданному SVG-контуру. */
function LogIcon({ path }: { path: string }) {
  return (
    <svg
      class="icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

/** @brief Запрашиваем журнал только по действию администратора. Закрытие удаляет текст из панели. */
export function SystemLogs({
  service,
  transport,
  initiallyOpen = false,
}: {
  service: 'hub' | 'cloud';
  transport?: LogTransport;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      class="panel system-logs"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <LogIcon path="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM7 8l4 4-4 4m6 0h4" />
        <span>
          <strong>Технический журнал {service === 'hub' ? 'хаба' : 'облака'}</strong>
          <small>Файлы за последние 7 дней · Время UTC</small>
        </span>
        <LogIcon path="m6 9 6 6 6-6" />
      </summary>
      {open && <LogFiles transport={transport} />}
    </details>
  );
}
