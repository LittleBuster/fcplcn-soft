/**
 * @file monitoring-tile.tsx
 * @brief Phase and heating status, with optional control of the PLC heating automation.
 */
import { Icon } from '../../icons';
import { deviceName, number, temperature } from '../../model';
import { HeatingHistoryButton } from '../heating-history/history-button';
import { PultFloorTemperatures } from './heating-floor';
import {
  pultFresh,
  pultIcons,
  pultLabels,
  type HeatingMonitoring,
  type PultMonitoringEntry,
} from './model';

const phaseLabels = {
  on: 'Под напряжением',
  outage: 'Нет питания',
  unknown: 'Нет данных',
  disabled: 'Мониторинг выключен',
};

/** @brief Определяет состояние каждой фазы с учётом свежести измерений. */
function showPower(entry: Extract<PultMonitoringEntry, { kind: 'power' }>, fresh: boolean) {
  const { module, line } = entry;
  const phases = line.phasePresent.map((present): keyof typeof phaseLabels => {
    if (!fresh) return 'unknown';
    if (!module.enabled) return 'disabled';
    if (present === null) return 'unknown';
    return present ? 'on' : 'outage';
  });
  const lost = phases.filter((phase) => phase === 'outage').length;
  const available = phases.filter((phase) => phase === 'on').length;
  let tone = 'unknown';
  let caption = 'Нет свежих данных';
  if (fresh && !module.enabled) {
    tone = 'off';
    caption = 'Мониторинг выключен';
  } else if (lost > 0) {
    tone = 'error';
    caption = lost === phases.length ? 'Питания нет' : lost === 1 ? 'Пропала фаза' : 'Пропали фазы';
  } else if (available > 0) {
    const allPresent = available === phases.length;
    tone = allPresent ? 'on' : 'warning';
    caption = allPresent ? 'Питание в норме' : 'Часть фаз без данных';
  } else if (fresh) {
    caption = 'Нет данных о фазах';
  }
  return {
    title: line.name || pultLabels.power,
    itemId: line.id,
    tone,
    caption,
    detail: (
      <div class="pult-monitoring-phases" role="group" aria-label="Состояние фаз">
        {phases.map((state, index) => {
          const label = `L${index + 1}`;
          return (
            <span
              key={label}
              class="pult-monitoring-phase"
              data-pult-phase={label}
              data-reading-state={state}
              role="img"
              aria-label={`${label} · ${phaseLabels[state]}`}
              title={phaseLabels[state]}
            >
              <span class="pult-monitoring-dot" aria-hidden="true" />
              {label}
            </span>
          );
        })}
      </div>
    ),
  };
}

/** @brief Различает работу автоматики, запрос тепла и ожидание по состоянию ПЛК. */
export function showHeating(module: HeatingMonitoring, fresh: boolean) {
  const {
    enabled,
    boilerAssigned,
    boilerActual,
    pumpAssigned,
    pumpActual,
    pumpSupplyTemperatureC,
    pumpReturnTemperatureC,
  } = module;
  const outputs = [
    {
      id: 'boiler',
      label: 'Котёл',
      assigned: boilerAssigned,
      actual: boilerActual,
      running: 'Запрос тепла',
      idle: 'Нет запроса',
    },
    {
      id: 'pump',
      label: 'Насос пола',
      assigned: pumpAssigned,
      actual: pumpActual,
      running: 'Вкл.',
      idle: 'Выкл.',
    },
  ];
  const known = outputs.filter(({ assigned, actual }) => assigned && actual !== null);
  const assignedCount = outputs.filter(({ assigned }) => assigned).length;
  const running = known.some(({ actual }) => actual === true);
  let tone = 'unknown';
  let caption = 'Нет свежих данных';
  if (fresh && !enabled) {
    tone = running ? 'warning' : 'off';
    caption = 'Модуль выключен';
  } else if (fresh && known.length < assignedCount) {
    tone = known.length ? 'warning' : 'unknown';
    caption = known.length ? 'Часть состояний неизвестна' : 'Нет данных о реле';
  } else if (fresh) {
    tone = running ? 'on' : 'off';
    caption = running ? 'Автоматика активна' : 'Ожидание';
  }
  return {
    title: pultLabels.heating,
    itemId: 'heating',
    tone,
    caption,
    detail: (
      <div class="pult-monitoring-outputs" role="group" aria-label="Состояние отопления">
        {outputs.map(({ id, label, assigned, actual, running, idle }) => {
          let state = 'unknown';
          let value = 'Нет данных';
          if (!assigned) {
            state = 'unassigned';
            value = 'Не назначено';
          } else if (fresh && actual !== null) {
            state = actual ? 'on' : 'off';
            value = actual ? running : idle;
          }
          return (
            <div key={id}>
              <div data-heating-output={id} data-reading-state={state}>
                <span class="pult-monitoring-dot" aria-hidden="true" />
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
              {id === 'pump' &&
                (assigned || pumpSupplyTemperatureC != null || pumpReturnTemperatureC != null) && (
                  <HeatingTemperatures
                    equipment="pump"
                    supply={fresh ? number(pumpSupplyTemperatureC) : null}
                    returnTemperature={fresh ? number(pumpReturnTemperatureC) : null}
                  />
                )}
            </div>
          );
        })}
      </div>
    ),
  };
}

/** @brief Отображает назначенные датчики температуры отопления. */
export function HeatingTemperatures({
  equipment,
  supply,
  returnTemperature,
}: {
  equipment: 'boiler' | 'pump';
  supply: number | null;
  returnTemperature: number | null;
}) {
  const boiler = equipment === 'boiler';
  const readings = [
    { key: 'supply', label: 'Подача', value: supply },
    { key: 'return', label: 'Обратка', value: returnTemperature },
  ];
  return (
    <dl
      class={boiler ? 'pult-tile-readings pult-boiler-temperatures' : 'pult-pump-temperatures'}
      aria-label={boiler ? 'Температуры котла' : 'Температуры насоса пола'}
    >
      {readings.map(({ key, label, value }) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd
            data-boiler-temperature={boiler ? key : undefined}
            data-pump-temperature={boiler ? undefined : key}
            class={
              boiler ? `pult-tile-reading${key === 'return' ? ' pult-tile-humidity' : ''}` : ''
            }
            data-available={value !== null}
            title={label}
          >
            {temperature(value)}
            {value !== null && <small>°C</small>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** @brief Показывает состояние линии питания или автоматики отопления на пульте. */
export function PultMonitoringTile({
  entry,
  connected,
  openDevice,
  heatingControl,
}: {
  entry: PultMonitoringEntry;
  connected: boolean;
  openDevice: (id: string) => void;
  heatingControl?: { disabled: boolean; pending: boolean; toggle: () => void };
}) {
  const { device, kind } = entry;
  const fresh = pultFresh(entry, connected);
  const heating = entry.kind === 'heating' ? entry.module : null;
  const action = !fresh
    ? 'Автоматика отопления недоступна'
    : heating?.enabled
      ? 'Выключить автоматику отопления'
      : 'Включить автоматику отопления';
  const { title, itemId, tone, caption, detail } =
    entry.kind === 'power' ? showPower(entry, fresh) : showHeating(entry.module, fresh);
  return (
    <article
      class={`pult-tile pult-kind-${kind} pult-state-${tone}`}
      data-pult-tile={entry.key}
      data-device-id={device.id}
      data-controller-kind={kind}
      data-item-id={itemId}
      data-pult-state={tone}
    >
      <div class="pult-tile-face pult-monitoring-face">
        <div class="pult-tile-top pult-monitoring-top">
          <span class="pult-tile-icon">
            <Icon name={pultIcons[kind]} />
          </span>
          {heating ? (
            <HeatingTemperatures
              equipment="boiler"
              supply={fresh ? number(heating.supplyTemperatureC) : null}
              returnTemperature={fresh ? number(heating.returnTemperatureC) : null}
            />
          ) : (
            detail
          )}
        </div>
        <span class="pult-tile-name">{title}</span>
        <span class="pult-tile-state">{caption}</span>
        {heating && (
          <>
            {heatingControl && (
              <button
                type="button"
                class="pult-tile-power"
                data-pult-command
                aria-label={action}
                title={action}
                aria-pressed={fresh ? heating.enabled : 'mixed'}
                aria-busy={heatingControl.pending}
                disabled={!fresh || heatingControl.disabled || heatingControl.pending}
                onClick={heatingControl.toggle}
              >
                <Icon name={heatingControl.pending ? 'refresh' : 'power'} />
              </button>
            )}
            {detail}
            <PultFloorTemperatures
              device={deviceName(device)}
              circuits={heating.floorTemperatures ?? []}
              fresh={fresh}
            />
          </>
        )}
      </div>
      <div class="pult-tile-footer">
        <button
          class="pult-tile-source"
          type="button"
          aria-label={`Открыть контроллер ${deviceName(device)}`}
          onClick={() => openDevice(device.id)}
        >
          <span>{deviceName(device)}</span>
          <span>
            {kind === 'power' && pultLabels.power} <Icon name="arrow" />
          </span>
        </button>
        {heating && <HeatingHistoryButton deviceId={device.id} name={deviceName(device)} footer />}
      </div>
    </article>
  );
}
