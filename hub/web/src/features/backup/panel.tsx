/**
 * @file panel.tsx
 * @brief Резервные копии доступны только в локальной панели после входа.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../../shared/types.js';
import { api, ApiError, jsonBody } from '../../api';
import { Icon } from '../../icons';
import {
  backupPath,
  exportZip,
  previewZip,
  type ArchivePreview,
  type BackupStatus,
} from './archive';
import { ArchiveDetails, RestoredStatus, VideoPath } from './details';
import { ArchiveControls, MaintenanceControls, RestoreControls, ResumeRecordings } from './forms';
import './style.css';

const tasks = {
  export: 'Создаём защищённый архив',
  preview: 'Загружаем и проверяем архив',
  restore: 'Восстанавливаем хаб из копии',
  cancel: 'Отменяем перенос',
  continue: 'Продолжаем восстановление',
  rollback: 'Возвращаем прежние данные',
  recordings: 'Возобновляем запись камер',
};
type Task = keyof typeof tasks;

interface Props {
  maintenance?: boolean;
  snapshot?: HubSnapshot | null;
  restore?: boolean;
  onSelect?: (view: 'backup' | 'restore' | 'cloud') => void;
  onBusy: (busy: boolean) => void;
  onMaintenance?: () => void;
}

/** @brief На время операции блокируем навигацию, чтобы не потерять результат загрузки. */
function Progress({ task }: { task: Task }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      class="panel backup-card backup-progress"
      ref={ref}
      onCancel={(event) => event.preventDefault()}
      aria-labelledby="backup-task"
    >
      <h2 id="backup-task">
        <Icon name="refresh" /> {tasks[task]}
      </h2>
      <progress aria-label={tasks[task]} />
      <p>Оставьте страницу открытой до завершения операции.</p>
    </dialog>
  );
}

/** @brief Ведёт пользователя от выбора операции до проверки результата восстановления. */
export function BackupPanel({
  maintenance,
  onMaintenance,
  snapshot,
  onBusy,
  restore,
  onSelect,
}: Props) {
  const [status, setStatus] = useState<BackupStatus>();
  const [preview, setPreview] = useState<ArchivePreview>();
  const [task, setTask] = useState<Task>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const running = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    /** @brief Предупреждает об уходе со страницы во время операции с резервной копией. */
    const warn = (event: BeforeUnloadEvent) => {
      if (!running.current) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      active.current = false;
      onBusy(false);
    };
  }, []);
  useEffect(() => {
    if (error || notice) window.scrollTo({ top: 0 });
  }, [error, notice]);
  useEffect(() => {
    if (task) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    /** @brief Синхронизирует состояние резервного копирования с хабом. */
    async function read() {
      try {
        const next = await api<BackupStatus>(backupPath, { signal });
        if (signal.aborted || running.current) return;
        const locked = next.transfer || next.recovery;
        if (locked && !maintenance) return onMaintenance?.();
        if (!locked && maintenance && !next.busy) return window.location.reload();
        setStatus(next);
        if (next.busy) timer = window.setTimeout(read, 2000);
      } catch (reason) {
        if (signal.aborted || running.current) return;
        if (reason instanceof ApiError && reason.status === 401) return window.location.reload();
        setStatus(undefined);
        setError(reason instanceof Error ? reason.message : 'Не удалось прочитать состояние хаба.');
      }
    }
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [refresh, task]);

  /** @brief Сбрасывает сообщения и предпросмотр перед выбором следующего архива. */
  function reset() {
    setError('');
    setNotice('');
    setPreview(undefined);
  }

  /** @brief Запускает выбранную операцию и исключает повторную отправку формы. */
  async function submit(event: SubmitEvent, current: Task) {
    event.preventDefault();
    if (!status || status.busy || running.current) return;
    const form = event.currentTarget as HTMLFormElement;
    const fields = new FormData(form);
    const password = String(fields.get('password') || '');
    const adminPassword = String(fields.get('adminPassword') || '');
    setError('');
    setNotice('');
    if (
      (current === 'export' || current === 'preview') &&
      (password.length < 12 || new TextEncoder().encode(password).length > 256)
    ) {
      setError('Пароль архива должен содержать от 12 символов до 256 байт.');
      return;
    }
    if (current === 'export' && password !== fields.get('repeat')) {
      setError('Пароли архива не совпадают.');
      return;
    }
    running.current = true;
    setTask(current);
    onBusy(true);
    try {
      if (current === 'export') {
        const transfer = fields.has('transfer');
        await exportZip(password, adminPassword, transfer);
        if (!active.current) return;
        form.reset();
        if (transfer) onMaintenance?.();
        else setNotice('Копия создана. Проверьте ZIP в загрузках браузера.');
      } else if (current === 'preview') {
        const copy = await previewZip(fields.get('archive') as File, password, adminPassword);
        if (!active.current) return;
        setPreview(copy);
        window.scrollTo({ top: 0, behavior: 'instant' });
      } else {
        const result = await api<{ ok: boolean }>(backupPath + '/' + current, {
          method: 'POST',
          ...jsonBody({
            adminPassword,
            ...(current === 'cancel' ? {} : { confirm: true }),
            ...(current === 'restore'
              ? {
                  id: preview?.id,
                  enableRecordings: status.recordingsReady && fields.has('enableRecordings'),
                }
              : {}),
          }),
        });
        if (result?.ok !== true) throw new Error('Хаб не подтвердил операцию.');
        running.current = false;
        window.history.replaceState(null, '', '#system/backup');
        window.location.reload();
      }
    } catch (reason) {
      if (active.current)
        setError(
          reason instanceof Error && !(reason instanceof TypeError)
            ? reason.message
            : 'Связь с хабом прервалась. Проверьте состояние операции перед повтором.',
        );
    } finally {
      running.current = false;
      onBusy(false);
      if (active.current) setTask(undefined);
    }
  }

  const restricted = Boolean(maintenance || status?.transfer || status?.recovery);
  /** @brief Выбирает продолжение, откат или обычную операцию с архивом. */
  function submitArchive(event: SubmitEvent) {
    if (status?.recovery) {
      const action = (event.submitter as HTMLButtonElement)?.value;
      if (action === 'continue' || action === 'rollback') return submit(event, action);
      event.preventDefault();
      return;
    }
    return submit(
      event,
      status?.transfer ? 'cancel' : preview ? 'restore' : restore ? 'preview' : 'export',
    );
  }
  return (
    <section class="hub-backup" data-system-backup>
      <div class="page-heading">
        <div>
          <p class="eyebrow">{maintenance ? 'Резервные копии' : 'Система'}</p>
          <h1>
            {maintenance
              ? status?.recovery
                ? 'Восстановление прервано'
                : status?.transfer
                  ? 'Перенос подготовлен'
                  : 'Обслуживание хаба'
              : 'Резервные копии'}
            <span class="heading-dot">.</span>
          </h1>
          {!maintenance && (
            <p>Сохраните дом в защищённый ZIP или перенесите его на другой компьютер.</p>
          )}
        </div>
        <button
          type="button"
          class="button secondary"
          disabled={Boolean(task)}
          onClick={() => {
            setError('');
            setRefresh((n) => n + 1);
          }}
        >
          <Icon name="refresh" /> Обновить
        </button>
      </div>
      {task && <Progress task={task} />}
      {!status && !error && (
        <div class="panel loading-panel" role="status">
          <Icon name="refresh" /> Проверяем доступность копирования…
        </div>
      )}
      {status?.busy && (
        <div class="notice warning" role="status">
          <Icon name="clock" /> Хаб занят обслуживанием. Дождитесь окончания операции.
        </div>
      )}
      {status?.error && (
        <div class="notice error" role="alert">
          {status.error}
        </div>
      )}
      {notice && (
        <div class="notice success" role="status">
          <Icon name="check" /> {notice}
        </div>
      )}
      {error && (
        <div class="notice error" role="alert">
          <Icon name="alarm" /> {error}
        </div>
      )}
      {status && !status.busy && (
        <>
          {!restricted && !restore && (status.restoredAt || status.recordingsPaused) && (
            <div
              class={
                status.restoredAt && status.recordingsPaused ? 'backup-layout' : 'backup-single'
              }
            >
              {status.restoredAt && (
                <RestoredStatus
                  status={status}
                  snapshot={snapshot}
                  paused={Boolean(task)}
                  onCloud={() => onSelect?.('cloud')}
                />
              )}
              {status.recordingsPaused && (
                <ResumeRecordings
                  status={status}
                  onSubmit={(event) => void submit(event, 'recordings')}
                />
              )}
            </div>
          )}
          {!restricted && (
            <div class="backup-switch" role="group" aria-label="Действия с копией">
              <button
                class={restore ? 'button secondary' : 'button'}
                aria-pressed={!restore}
                onClick={() => {
                  reset();
                  onSelect?.('backup');
                }}
              >
                <Icon name="backup" /> Создать копию
              </button>
              <button
                class={restore ? 'button' : 'button secondary'}
                aria-pressed={restore}
                onClick={() => {
                  reset();
                  onSelect?.('restore');
                }}
              >
                <Icon name="restore" /> Восстановить из ZIP
              </button>
            </div>
          )}
          <div class={restricted ? 'backup-single' : 'backup-layout'}>
            {!restricted && preview && <ArchiveDetails copy={preview} />}
            <form
              key={
                restricted ? 'maintenance' : preview ? 'confirm' : restore ? 'preview' : 'export'
              }
              class="panel backup-card"
              onSubmit={submitArchive}
            >
              {restricted ? (
                <MaintenanceControls recovery={status.recovery} />
              ) : preview ? (
                <RestoreControls status={status} onBack={reset} />
              ) : (
                <ArchiveControls restore={Boolean(restore)} />
              )}
            </form>
            {!restricted && !preview && (
              <aside class="panel backup-card backup-notes">
                <h2>
                  <Icon name="shield" /> {restore ? 'Перед восстановлением' : 'Что сохранится'}
                </h2>
                {restore ? (
                  <p>
                    Сначала хаб проверит пароль, содержимое архива и свободное место. Данные на этом
                    компьютере изменятся только после подтверждения.
                  </p>
                ) : (
                  <p>
                    Настройки дома, ПЛК и камер на хабе, экраны монитора, сценарии, история, учётная
                    запись, доступ MQTT и привязка облака.
                  </p>
                )}
                <p>Собственные настройки ПЛК и данные в облаке сохраняются на своих устройствах.</p>
                <VideoPath status={status} />
                <p class="notice warning">
                  <Icon name="clock" />{' '}
                  {restore
                    ? 'До подтверждения переноса отключите старый хаб, чтобы домом управлял только один компьютер.'
                    : 'Во время создания копии управление через хаб и запись камер приостановятся. Локальная автоматика ПЛК продолжит работу.'}
                </p>
              </aside>
            )}
          </div>
        </>
      )}
    </section>
  );
}
