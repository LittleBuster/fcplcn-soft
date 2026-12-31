/**
 * @file summary.tsx
 * @brief Компактная сводка пульта по фактической охране, температуре и связи.
 */
import { useRef, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../../shared/types.js';
import type { PultSettingsView, PultTemperatureSource } from '../../../../shared/pult.js';
import { Icon } from '../../icons';
import { deviceName, number, temperature, text } from '../../model';
import { canConfigure } from '../../portal';
import { MeteoHistoryButton, MeteoHistoryDialog } from '../meteo/history-button';
import { pultAirReading, type PultEntry } from './model';
import { PultNetworkSummary } from './network-summary';
import { PultSecuritySummary } from './security-summary';
import { TemperatureSettings } from './temperature-settings';

/** @brief Извлекает подтверждённое показание выбранного датчика. */
function temperatureReading(
  entries: PultEntry[],
  connected: boolean,
  source: PultTemperatureSource,
) {
  const entry = entries.find(
    (value) =>
      value.kind === 'meteo' &&
      value.device.id === source.deviceId &&
      text(value.item.id) === source.itemId,
  );
  const air = pultAirReading(entries, connected, source);
  const humidity = number(air?.item.humidityPct);
  const name = text(entry?.item.name, source.itemName);
  const controller = entry ? deviceName(entry.device) : source.deviceName;
  return {
    sensor: { deviceId: source.deviceId, sensorId: source.itemId, name },
    controller,
    label: `${controller} · ${name}`,
    value: air ? `${temperature(air.item.temperatureC)} °C` : null,
    humidity:
      humidity !== null && humidity >= 0 && humidity <= 100
        ? `${humidity.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} %`
        : null,
  };
}

/** @brief Показывает относительную влажность при наличии измерения. */
function Humidity({ value }: { value: string }) {
  return (
    <span class="pult-temperature-humidity" data-pult-temperature-humidity title="Влажность">
      <Icon name="droplet" />
      {value}
    </span>
  );
}

/** @brief У каждого показания своя кнопка графика и независимая проверка свежести. */
function CompactTemperature({
  reading,
  showController,
}: {
  reading: ReturnType<typeof temperatureReading>;
  showController: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { sensor, controller, label, value, humidity } = reading;
  const caption = value ? label : `${label} · Нет свежих данных`;
  const description = [caption, value, humidity && `Влажность ${humidity}`]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <button
        type="button"
        class="pult-temperature-reading"
        title={description}
        aria-label={`График · ${description}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span class="pult-temperature-heading">
          <span data-pult-temperature-source>{showController ? controller : sensor.name}</span>
          <Icon name="activity" />
        </span>
        <strong data-pult-temperature-value>{value ?? '—'}</strong>
        {humidity && <Humidity value={humidity} />}
      </button>
      {open && <MeteoHistoryDialog {...sensor} onClose={() => setOpen(false)} />}
    </>
  );
}

/** @brief Показывает сводку без команд постановки и без запуска домашних сценариев. */
export function PultSummary({
  snapshot,
  entries,
  connected,
  onPultSettingsSaved,
}: {
  snapshot: HubSnapshot;
  entries: PultEntry[];
  connected: boolean;
  onPultSettingsSaved?: (value: PultSettingsView) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [accepted, setAccepted] = useState<PultSettingsView | null>(null);
  const configureButton = useRef<HTMLButtonElement>(null);
  const settings =
    snapshot.pult && (!accepted || snapshot.pult.revision >= accepted.revision)
      ? snapshot.pult
      : accepted;
  const readings = [settings?.temperatureSource, settings?.secondaryTemperatureSource].flatMap(
    (source) => (source ? [temperatureReading(entries, connected, source)] : []),
  );
  const [first, second] = readings;
  /** @brief Закрывает настройку датчиков сводки. */
  const closeSettings = () => {
    setEditing(false);
    configureButton.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <div class="pult-summary">
        <PultSecuritySummary snapshot={snapshot} connected={connected} />
        <section
          class={`pult-summary-card pult-summary-climate${first && !second ? ' pult-summary-with-chart' : ''}`}
          aria-label="Температура воздуха"
          data-pult-temperature
        >
          {canConfigure ? (
            <button
              ref={configureButton}
              type="button"
              class="pult-summary-icon pult-temperature-configure"
              data-pult-temperature-configure
              aria-label="Выбрать датчик температуры"
              title="Выбрать датчик температуры"
              aria-expanded={editing}
              aria-controls="pult-temperature-settings"
              onClick={() => setEditing(true)}
            >
              <Icon name="thermometer" />
              <span class="pult-temperature-configure-badge">
                <Icon name="settings" />
              </span>
            </button>
          ) : (
            <span class="pult-summary-icon">
              <Icon name="thermometer" />
            </span>
          )}
          {second ? (
            <div class="pult-temperature-pair">
              {readings.map((reading) => (
                <CompactTemperature
                  key={`${reading.sensor.deviceId}/${reading.sensor.sensorId}`}
                  reading={reading}
                  showController={
                    first.sensor.name === second.sensor.name &&
                    first.controller !== second.controller
                  }
                />
              ))}
            </div>
          ) : (
            <>
              <div>
                <span class="pult-summary-label">Температура</span>
                <strong data-pult-temperature-value>{first?.value ?? '—'}</strong>
                {first?.humidity && <Humidity value={first.humidity} />}
                <small data-pult-temperature-source>{first?.label ?? 'Выберите датчик'}</small>
                {first && !first.value ? (
                  <small class="pult-temperature-unavailable" data-pult-temperature-status>
                    Нет свежих данных
                  </small>
                ) : null}
              </div>
              {first && (
                <MeteoHistoryButton
                  key={`${first.sensor.deviceId}/${first.sensor.sensorId}`}
                  {...first.sensor}
                  iconOnly
                />
              )}
            </>
          )}
        </section>
        <PultNetworkSummary snapshot={snapshot} connected={connected} />
      </div>
      {editing && canConfigure ? (
        <TemperatureSettings
          entries={entries}
          settings={settings}
          onSaved={(value) => {
            setAccepted(value);
            onPultSettingsSaved?.(value);
          }}
          onClose={closeSettings}
        />
      ) : null}
    </>
  );
}
