/**
 * @file library.tsx
 * @brief Библиотека мгновенных сценариев, расписаний и журнал планировщика.
 */
import type { ScenesSnapshot } from '../../../../shared/types.js';
import { Icon } from '../../icons';
import { canConfigure } from '../../portal';
import { resolveSceneAppearance } from './appearance';
import { fixedSceneActions, weekdays } from './editor-options';
import { scenes, readableError } from './labels';
import type { ScenesPanelModel } from './use-scenes-panel';
import type { ScenesPanelProps } from './types';

const actionForms = new Intl.PluralRules('ru');

/** @brief Согласует слово «действие» с количеством команд сценария. */
function actionCount(count: number) {
  const form = actionForms.select(count);
  return `${count} ${form === 'one' ? 'действие' : form === 'few' ? 'действия' : 'действий'}`;
}

interface SceneLibraryProps extends Pick<
  ScenesPanelModel,
  | 'group'
  | 'setGroup'
  | 'create'
  | 'busy'
  | 'storageError'
  | 'grouped'
  | 'edit'
  | 'blocked'
  | 'restriction'
  | 'run'
> {
  snapshot: ScenesSnapshot;
  devices: ScenesPanelProps['devices'];
  scheduleControl?: ScenesPanelProps['scheduleControl'];
}

/** @brief Разделяет способы запуска, сохраняя ручной запуск запланированных сценариев. */
export function SceneLibrary({
  snapshot,
  devices,
  scheduleControl,
  group,
  setGroup,
  create,
  busy,
  storageError,
  grouped,
  edit,
  blocked,
  restriction,
  run,
}: SceneLibraryProps) {
  return (
    <section class="scene-library" aria-labelledby="scene-library-title">
      <div class="section-heading">
        <h2 id="scene-library-title">
          <Icon name="settings" />
          Все сценарии
        </h2>
        <button
          class="button small"
          data-scene-create
          hidden={!canConfigure}
          onClick={create}
          disabled={busy || Boolean(storageError) || snapshot.definitions.length >= 32}
        >
          <span>+</span>Создать сценарий
        </button>
      </div>
      <nav class="scene-group-tabs" aria-label="Виды сценариев">
        <button
          class={group === 'instant' ? 'active' : ''}
          data-scenes-group="instant"
          onClick={() => setGroup('instant')}
        >
          <Icon name="power" />
          Мгновенные
          <span>{snapshot.definitions.filter((entry) => !entry.schedule?.enabled).length}</span>
        </button>
        <button
          class={group === 'scheduled' ? 'active' : ''}
          data-scenes-group="scheduled"
          onClick={() => setGroup('scheduled')}
        >
          <Icon name="clock" />
          По расписанию
          <span>{snapshot.definitions.filter((entry) => entry.schedule?.enabled).length}</span>
        </button>
      </nav>
      <p class="scene-library-hint">
        {group === 'instant'
          ? 'Запускаются только по нажатию кнопки.'
          : 'Хаб запускает сценарий в выбранные дни и время, когда его расписание включено.'}
      </p>
      <div class="scene-library-grid">
        {grouped.map((definition) => {
          const builtin = scenes.some((scene) => scene.id === definition.id);
          const fixed = fixedSceneActions(definition.id, devices);
          const appearance = resolveSceneAppearance(definition);
          const permission = restriction(definition.id);
          return (
            <article
              class="scene-library-card panel scene-appearance"
              key={definition.id}
              data-scene-definition-id={definition.id}
              data-scene-id={builtin ? undefined : definition.id}
              data-scene-color={appearance.color}
              data-scene-icon={appearance.icon}
            >
              <div class="scene-library-card-heading">
                <span class="scene-library-icon">
                  <Icon name={appearance.icon} />
                </span>
                <div>
                  <h3>{definition.name}</h3>
                  <span>
                    {builtin ? 'Сценарий дома' : 'Свой сценарий'} ·{' '}
                    {actionCount(fixed.length + definition.actions.length)}
                  </span>
                </div>
                <button
                  class="scene-settings-button"
                  hidden={!canConfigure}
                  data-scene-settings={definition.id}
                  data-scene-settings-again={builtin ? definition.id : undefined}
                  onClick={() => edit(definition)}
                  disabled={busy || Boolean(storageError)}
                  title={`Настроить сценарий «${definition.name}»`}
                  aria-label={`Настроить сценарий ${definition.name}`}
                >
                  <Icon name="settings" />
                </button>
              </div>
              {definition.description ? <p>{definition.description}</p> : null}
              {definition.schedule?.enabled ? (
                <div class="scene-schedule-caption">
                  <Icon name="clock" />
                  <div>
                    <strong>
                      {definition.schedule.days.map((day) => weekdays[day - 1]).join(', ')} ·{' '}
                      {definition.schedule.time}
                    </strong>
                    <span>{definition.schedule.timeZone}</span>
                    {definition.schedule.paused && <span>Расписание выключено</span>}
                  </div>
                  {canConfigure && scheduleControl?.(definition, blocked)}
                </div>
              ) : null}
              <button
                class="button secondary small"
                data-scene-run={definition.id}
                data-scene-run-again={builtin ? definition.id : undefined}
                disabled={blocked || Boolean(permission)}
                onClick={() => void run(definition.id)}
              >
                <Icon name="power" />
                {permission || 'Запустить сейчас'}
              </button>
            </article>
          );
        })}
      </div>
      {!grouped.length ? (
        <div class="scene-empty-actions">
          <Icon name={group === 'scheduled' ? 'clock' : 'activity'} />
          <p>
            {group === 'scheduled'
              ? 'Сценариев по расписанию пока нет. Создайте сценарий и выберите дни и время.'
              : 'Мгновенных сценариев пока нет.'}
          </p>
        </div>
      ) : null}
      {snapshot.scheduler?.error ? (
        <div class="notice error" role="alert">
          {readableError(snapshot.scheduler.error)}
        </div>
      ) : null}
      {snapshot.scheduler?.events.length ? (
        <details class="scene-history">
          <summary>Журнал расписаний</summary>
          {snapshot.scheduler.events.slice(0, 10).map((event, index) => (
            <div class="scene-schedule-event" key={`${event.sceneId}/${event.dueAt}/${index}`}>
              <strong>{event.name}</strong>
              <span>
                {event.status === 'started'
                  ? 'Запущен'
                  : event.status === 'skipped'
                    ? 'Пропущен'
                    : 'Ошибка'}{' '}
                · {new Date(event.dueAt).toLocaleString('ru-RU')}
              </span>
              {event.reason ? <p>{readableError(event.reason)}</p> : null}
            </div>
          ))}
        </details>
      ) : null}
      <p class="scene-library-hint">
        Пропущенные запуски не догоняются после включения хаба. Доступность каждого PLC проверяется
        перед отправкой действия.
      </p>
    </section>
  );
}
