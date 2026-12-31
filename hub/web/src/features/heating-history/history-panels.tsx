/**
 * @file history-panels.tsx
 * @brief Prepare the chart series for the four Heating history views.
 */
import { useState } from 'preact/hooks';
import type { HeatingHistory } from '../../../../shared/heating-history.js';
import { number } from '../../model';
import { HeatingTemperatureChart, HeatingWorkChart, type TemperatureSeries } from './history-chart';

const panels = [
  { id: 'boiler', label: 'Котёл' },
  { id: 'pump', label: 'Насос пола' },
  { id: 'floor', label: 'Тёплый пол' },
  { id: 'work', label: 'Работа' },
] as const;
export type HeatingPanel = (typeof panels)[number]['id'];

/** @brief Сопоставляет температуры подачи и обратки. */
function PipeTemperatures({
  history,
  group,
}: {
  history: HeatingHistory;
  group: 'boiler' | 'pump';
}) {
  const [showDelta, setShowDelta] = useState(false);
  const boiler = group === 'boiler';
  const supply = history.points.map((point) =>
    number(boiler ? point.boilerSupplyC : point.pumpSupplyC),
  );
  const returnValues = history.points.map((point) =>
    number(boiler ? point.boilerReturnC : point.pumpReturnC),
  );
  const delta = supply.map((value, index) => {
    const returned = returnValues[index];
    return value !== null && returned !== null ? value - returned : null;
  });
  const canShowDelta = delta.some((value) => value !== null);
  const series: TemperatureSeries[] = [
    { id: 'supply', label: 'Подача', values: supply },
    { id: 'return', label: 'Обратка', values: returnValues },
  ];
  return (
    <>
      <HeatingTemperatureChart
        history={history}
        id={group}
        title={boiler ? 'Температура воды в котле' : 'Температура воды в контуре насоса'}
        series={series}
      />
      {canShowDelta && (
        <label class="heating-history-delta">
          <input
            type="checkbox"
            checked={showDelta}
            onChange={(event) => setShowDelta(event.currentTarget.checked)}
          />
          Показать ΔT
        </label>
      )}
      {showDelta && canShowDelta && (
        <HeatingTemperatureChart
          history={history}
          id={`${group}-delta`}
          title="Разница температур"
          series={[{ id: 'delta', label: 'Подача − обратка', values: delta }]}
        />
      )}
    </>
  );
}

/** @brief Показывает историю измерений выбранного контура тёплого пола. */
function FloorHistory({ history }: { history: HeatingHistory }) {
  const [selected, setSelected] = useState('');
  const circuit = history.circuits.find(({ id }) => id === selected);
  const bounds = history.points.map(({ floor }) => {
    const values = floor
      .map(({ temperatureC }) => number(temperatureC))
      .filter((value) => value !== null);
    return values.length
      ? { min: Math.min(...values), max: Math.max(...values) }
      : { min: null, max: null };
  });
  const series: TemperatureSeries[] = circuit
    ? [
        {
          id: 'floor',
          label: circuit.name,
          values: history.points.map(({ floor }) =>
            number(floor.find(({ id }) => id === circuit.id)?.temperatureC),
          ),
        },
      ]
    : [
        { id: 'min', label: 'Минимум', values: bounds.map(({ min }) => min) },
        { id: 'max', label: 'Максимум', values: bounds.map(({ max }) => max) },
      ];
  return (
    <>
      {history.circuits.length > 0 && (
        <label class="heating-history-circuit">
          Контур пола
          <select
            value={circuit?.id ?? ''}
            onChange={(event) => setSelected(event.currentTarget.value)}
          >
            <option value="">Все контуры · диапазон</option>
            {history.circuits.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      <HeatingTemperatureChart
        history={history}
        id="floor"
        title="Температура пола"
        series={series}
      />
    </>
  );
}

/** @brief Группирует графики котла, насоса и контуров тёплого пола. */
export function HeatingHistoryPanels({
  history,
  panel,
  setPanel,
}: {
  history: HeatingHistory;
  panel: HeatingPanel;
  setPanel: (panel: HeatingPanel) => void;
}) {
  return (
    <>
      <div class="heating-history-tabs" role="group" aria-label="Раздел графиков">
        {panels.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            class={`button small${id === panel ? '' : ' secondary'}`}
            aria-pressed={id === panel}
            onClick={() => setPanel(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {panel === 'boiler' || panel === 'pump' ? (
        <PipeTemperatures key={panel} history={history} group={panel} />
      ) : panel === 'floor' ? (
        <FloorHistory history={history} />
      ) : (
        <HeatingWorkChart history={history} />
      )}
    </>
  );
}
