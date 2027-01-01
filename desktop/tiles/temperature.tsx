/**
 * @file temperature.tsx
 * @brief Indoor and outdoor sensor selection.
 */
import { useRef } from 'preact/hooks';
import type { PultSettingsView } from '../../hub/shared/pult';
import type { PultEntry } from '../../hub/web/src/features/pult/model';
import { TemperatureSettings } from '../../hub/web/src/features/pult/temperature-settings';
import { MeteoHistoryDialog } from '../../hub/web/src/features/meteo/history-button';
import { useHistoryDialog } from '../../hub/web/src/hooks/use-history-dialog';
import type { PanelSession } from './panels';
import './temperature.css';

export interface TemperatureSession extends Pick<PanelSession, 'home' | 'user'> {
  tab: 'temperature' | 'temperature-chart';
  entries: PultEntry[];
  settings: PultSettingsView;
  secondary: boolean;
  onSaved: (settings: PultSettingsView) => void;
  onClose: () => void;
}

/** @brief Configure both dashboard temperature sources. */
export function TemperaturePanel({ session }: { session: TemperatureSession }) {
  const { entries, settings, onSaved, onClose } = session;
  const dialog = useRef<HTMLDialogElement>(null);
  const source = session.secondary
    ? settings.secondaryTemperatureSource
    : settings.temperatureSource;
  const edit = session.tab === 'temperature' && session.user.isAdmin && session.home.canConfigure;
  useHistoryDialog(dialog, edit);
  if (!edit)
    return session.tab === 'temperature-chart' && source ? (
      <MeteoHistoryDialog
        deviceId={source.deviceId}
        sensorId={source.itemId}
        name={source.itemName}
        onClose={onClose}
      />
    ) : null;
  return (
    <dialog
      ref={dialog}
      class="pult-page temperature-dialog"
      aria-labelledby="pult-temperature-settings-title"
      onClose={onClose}
      onCancel={(event) => {
        if (dialog.current?.querySelector('form[aria-busy="true"]')) event.preventDefault();
      }}
    >
      <TemperatureSettings
        entries={entries}
        settings={settings}
        onSaved={onSaved}
        onClose={onClose}
      />
    </dialog>
  );
}
