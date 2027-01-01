/**
 * @file forms.tsx
 * @brief Формы архива, подключения диска, отмены переноса и восстановления после сбоя.
 */
import { useState } from 'preact/hooks';
import { Icon } from '../../icons';
import type { BackupStatus } from './archive';
import { size, VideoPath } from './details';

/** @brief Запрашивает пароль администратора для подтверждения операции с архивом. */
function AdminPassword() {
  return (
    <label class="backup-field">
      Пароль администратора этого хаба
      <input type="password" autoComplete="current-password" name="adminPassword" maxLength={256} />
      <small>Если пароль пока не задан, оставьте поле пустым.</small>
    </label>
  );
}

/** @brief Показывает параметры возобновления записи камер после восстановления. */
export function ResumeRecordings({
  status,
  onSubmit,
}: {
  status: BackupStatus;
  onSubmit: (event: SubmitEvent) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <form class="panel backup-card" onSubmit={onSubmit}>
      <h2>
        <Icon name="camera" />
        Запись камер приостановлена
      </h2>
      <VideoPath status={status} />
      {status.recordingsReady ? (
        <>
          <AdminPassword />
          <label class="backup-check">
            <input
              type="checkbox"
              name="confirm"
              required
              checked={confirm}
              onChange={(event) => setConfirm(event.currentTarget.checked)}
            />
            Подтверждаю выбор диска. Разрешаю запись и очистку старых фрагментов.
          </label>
          <button type="submit" class="button" disabled={!confirm}>
            <Icon name="camera" />
            Возобновить запись
          </button>
        </>
      ) : (
        <p>Подключите прежний диск и нажмите «Обновить».</p>
      )}
    </form>
  );
}

/** @brief Предлагает действия для текущего состояния обслуживания хаба. */
export function MaintenanceControls({ recovery }: { recovery: boolean }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      {recovery ? (
        <p>
          Восстановление прервалось. Продолжите перенос из проверенной копии или верните данные,
          которые были на этом хабе до восстановления.
        </p>
      ) : (
        <p>
          Хаб приостановил управление домом и запись камер. Проверьте ZIP в загрузках. Для переезда
          отключите этот хаб и восстановите копию на новом компьютере. Сохраните привязку к облаку.
        </p>
      )}
      <AdminPassword />
      <label class="backup-check">
        <input
          type="checkbox"
          required
          checked={confirm}
          onChange={(event) => setConfirm(event.currentTarget.checked)}
        />
        Другой хаб не управляет этим домом
      </label>
      <div class="backup-actions">
        {recovery ? (
          <>
            <button type="submit" name="task" value="continue" class="button" disabled={!confirm}>
              <Icon name="arrow" /> Продолжить восстановление
            </button>
            <button
              type="submit"
              name="task"
              value="rollback"
              class="button secondary"
              disabled={!confirm}
            >
              <Icon name="restore" /> Откатить
            </button>
          </>
        ) : (
          <button
            type="submit"
            name="task"
            value="cancel"
            class="button secondary"
            disabled={!confirm}
          >
            <Icon name="back" /> Отменить перенос и возобновить работу
          </button>
        )}
      </div>
    </>
  );
}

/** @brief Собирает параметры создания или выбора архива для восстановления. */
export function ArchiveControls({ restore }: { restore: boolean }) {
  const [transfer, setTransfer] = useState(false);
  const [file, setFile] = useState<File>();
  return (
    <>
      <h2>
        <Icon name={restore ? 'restore' : 'backup'} />{' '}
        {restore ? 'Проверка архива' : 'Новая копия хаба'}
      </h2>
      {restore && (
        <label class="backup-field">
          Файл резервной копии
          <input
            type="file"
            accept=".zip,application/zip"
            name="archive"
            required
            onChange={(event) => setFile(event.currentTarget.files?.[0])}
          />
          <small>
            {file ? file.name + ' · ' + size(file.size) : 'Выберите ZIP из доверенного источника.'}
          </small>
        </label>
      )}
      <AdminPassword />
      <label class="backup-field">
        Пароль архива
        <input
          name="password"
          type="password"
          required
          minLength={12}
          autoComplete={restore ? 'off' : 'new-password'}
        />
        {!restore && (
          <small>
            От 12 символов. Сохраните пароль отдельно. Без него восстановить копию невозможно.
          </small>
        )}
      </label>
      {!restore && (
        <>
          <label class="backup-field">
            Повторите пароль архива
            <input
              name="repeat"
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
            />
          </label>
          <label class="backup-check">
            <input
              name="transfer"
              type="checkbox"
              checked={transfer}
              onChange={(event) => setTransfer(event.currentTarget.checked)}
            />
            <span>
              Подготовить к переносу<small>Только для замены компьютера хаба</small>
            </span>
          </label>
        </>
      )}
      {transfer && (
        <p class="notice warning">
          <Icon name="alarm" />
          После создания ZIP этот хаб останется в режиме обслуживания. Управление и запись камер
          возобновятся только при отмене переноса.
        </p>
      )}
      <button class="button" type="submit" disabled={restore && !file?.size}>
        <Icon name={restore ? 'search' : 'backup'} />
        {restore ? 'Проверить архив' : transfer ? 'Скачать ZIP и приостановить хаб' : 'Скачать ZIP'}
      </button>
    </>
  );
}

/** @brief Выводит подтверждение восстановления с возможностью вернуться к выбору. */
export function RestoreControls({ status, onBack }: { status: BackupStatus; onBack: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <h2>
        <Icon name="restore" /> Восстановление данных
      </h2>
      <p class="notice warning">
        <Icon name="alarm" />
        Дом и учётная запись на этом хабе будут заменены данными из ZIP. Для нового входа нужны
        логин и пароль из копии.
      </p>
      <VideoPath status={status} />
      <label class="backup-check">
        <input type="checkbox" name="enableRecordings" disabled={!status.recordingsReady} />
        <span>
          Подключить диск и включить запись камер
          <small>Регистратор сможет удалять старые записи. Сначала проверьте путь к видео.</small>
        </span>
      </label>
      <AdminPassword />
      <label class="backup-check">
        <input
          type="checkbox"
          name="confirm"
          required
          checked={confirm}
          onChange={(event) => setConfirm(event.currentTarget.checked)}
        />
        Подтверждаю замену данных на этом хабе. При переносе прежний хаб отключён.
      </label>
      <div class="backup-actions">
        <button type="button" class="button secondary" onClick={onBack}>
          Назад
        </button>
        <button class="button backup-reset" type="submit" disabled={!confirm}>
          Сбросить этот хаб и восстановить
        </button>
      </div>
    </>
  );
}
