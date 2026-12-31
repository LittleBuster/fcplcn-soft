/**
 * @file heating-floor.tsx
 * @brief Live floor temperature range and readings for the configured heating circuits.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { Icon } from '../../icons';
import { number, temperature } from '../../model';

interface FloorCircuit {
  id: string;
  name: string;
  temperatureC: number | null;
}

const pluralRules = new Intl.PluralRules('ru');

/** @brief Подбирает форму слова «контур» для указанного количества. */
function circuitCount(count: number) {
  const form = pluralRules.select(count);
  return `${count} ${form === 'one' ? 'контур' : form === 'few' ? 'контура' : 'контуров'}`;
}

/** @brief Показывает температуру каждого назначенного контура тёплого пола. */
function FloorTemperaturesDialog({
  device,
  measured,
  missing,
  onClose,
}: {
  device: string;
  measured: FloorCircuit[];
  missing: FloorCircuit[];
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      class="pult-summary-dialog pult-floor-dialog"
      aria-labelledby={title}
      onClose={onClose}
    >
      <header class="pult-summary-dialog-header">
        <h2 id={title}>
          <Icon name="thermometer" />
          Температура тёплого пола
        </h2>
        <button
          class="button secondary small"
          type="button"
          onClick={() => dialog.current?.close()}
        >
          Закрыть
        </button>
      </header>
      <p class="pult-floor-device">
        {device} · {circuitCount(measured.length + missing.length)}
      </p>
      {measured.length > 0 && (
        <ul class="pult-floor-circuits" aria-label="Контуры с показаниями">
          {measured.map(({ id, name, temperatureC }) => (
            <li key={id} data-floor-circuit={id}>
              <span>{name || id}</span>
              <strong>{temperature(temperatureC)} °C</strong>
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && (
        <section class="pult-floor-missing" aria-label="Без свежих показаний">
          <h3>Нет свежих показаний</h3>
          <ul class="pult-floor-circuits">
            {missing.map(({ id, name }) => (
              <li key={id} data-floor-circuit={id}>
                <span>{name || id}</span>
                <strong>—</strong>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!measured.length && !missing.length && <p>Контуры тёплого пола не настроены.</p>}
    </dialog>
  );
}

/** @brief Выводит диапазон температур пола со ссылкой на показания отдельных контуров. */
export function PultFloorTemperatures({
  device,
  circuits,
  fresh,
}: {
  device: string;
  circuits: FloorCircuit[];
  fresh: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const measured: (FloorCircuit & { temperatureC: number })[] = [];
  const missing: FloorCircuit[] = [];
  for (const circuit of circuits) {
    const temperatureC = fresh ? number(circuit.temperatureC) : null;
    if (temperatureC === null) missing.push(circuit);
    else measured.push({ ...circuit, temperatureC });
  }
  const values = measured.map(({ temperatureC }) => temperatureC);
  const min = values.length ? temperature(Math.min(...values)) : '—';
  const max = values.length ? temperature(Math.max(...values)) : '—';
  const range = min === max ? min : `${min}–${max}`;

  return (
    <>
      {circuits.length > 0 && (
        <button
          ref={trigger}
          type="button"
          class="pult-floor-trigger"
          data-pult-floor-temperatures
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          <span>
            Тёплый пол <small>{circuitCount(circuits.length)}</small>
          </span>
          <strong data-floor-temperature-range data-available={values.length > 0}>
            {range}
            {values.length > 0 && ' °C'}
          </strong>
          <Icon name="arrow" />
        </button>
      )}
      {open && (
        <FloorTemperaturesDialog
          device={device}
          measured={measured}
          missing={missing}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
