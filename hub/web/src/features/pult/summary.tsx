/** @file Компактная сводка пульта по фактической охране, одному датчику воздуха и связи. */
import { useRef, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../../shared/types.js';
import type { PultSettingsView } from '../../../../shared/pult.js';
import { Icon } from '../../icons';
import { deviceName, temperature, text } from '../../model';
import { canConfigure, portal } from '../../portal';
import { MeteoHistoryButton } from '../meteo/history-button';
import { pultAirReading, type PultEntry } from './model';
import { PultNetworkSummary } from './network-summary';
import { PultSecuritySummary } from './security-summary';
import { TemperatureSettings } from './temperature-settings';

/** Показывает сводку без команд постановки и без запуска домашних сценариев. */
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
  const source = settings?.temperatureSource;
  const historySource = portal ? null : source;
  const entry = source
    ? entries.find(
        (value) =>
          value.kind === 'meteo' &&
          value.device.id === source.deviceId &&
          text(value.item.id) === source.itemId,
      )
    : undefined;
  const air = pultAirReading(entries, connected, source);
  const sourceName = text(entry?.item.name, source?.itemName);
  const sourceLabel = source
    ? `${entry ? deviceName(entry.device) : source.deviceName} · ${sourceName}`
    : 'Выберите датчик';
  const closeSettings = () => {
    setEditing(false);
    configureButton.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <div class="pult-summary">
        <PultSecuritySummary snapshot={snapshot} connected={connected} />
        <section
          class={`pult-summary-card pult-summary-climate${historySource ? ' pult-summary-with-chart' : ''}`}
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
          <div>
            <span class="pult-summary-label">Температура</span>
            <strong data-pult-temperature-value>
              {air ? `${temperature(air.item.temperatureC)} °C` : '—'}
            </strong>
            <small data-pult-temperature-source>{sourceLabel}</small>
            {source && !air ? (
              <small class="pult-temperature-unavailable" data-pult-temperature-status>
                Нет свежих данных
              </small>
            ) : null}
          </div>
          {historySource && (
            <MeteoHistoryButton
              key={`${historySource.deviceId}/${historySource.itemId}`}
              deviceId={historySource.deviceId}
              sensorId={historySource.itemId}
              name={sourceName}
              iconOnly
            />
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
