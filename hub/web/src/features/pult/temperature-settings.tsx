/**
 * @file temperature-settings.tsx
 * @brief Выбор двух датчиков верхней карточки пульта с общим черновиком и проверкой ревизии.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PultSettingsView, PultTemperatureSource } from '../../../../shared/pult.js';
import { api, ApiError, jsonBody } from '../../api';
import { Icon } from '../../icons';
import { deviceName, text } from '../../model';
import type { PultEntry } from './model';
import './temperature-settings.css';

interface TemperatureSettingsProps {
  entries: PultEntry[];
  settings: PultSettingsView | null;
  onSaved: (value: PultSettingsView) => void;
  onClose: () => void;
}

interface SensorOption extends PultTemperatureSource {
  online: boolean;
}

type SensorRef = Pick<PultTemperatureSource, 'deviceId' | 'itemId'>;

/** @brief Оставляет в ссылке на датчик только идентификаторы ПЛК и канала. */
const reference = (source?: SensorRef | null): SensorRef | null =>
  source ? { deviceId: source.deviceId, itemId: source.itemId } : null;

/** @brief Сохраняет в списке ранее выбранные, но временно недоступные датчики. */
const savedOptions = (settings: PultSettingsView | null): SensorOption[] =>
  [settings?.temperatureSource, settings?.secondaryTemperatureSource].flatMap((source) =>
    source ? [{ ...source, online: false }] : [],
  );

/** @brief Связывает выбор ПЛК и датчика для одной позиции сводки. */
function SensorFields({
  value,
  other,
  devices,
  sensors,
  disabled,
  secondary = false,
  onChange,
}: {
  value: SensorRef | null;
  other: SensorRef | null;
  devices: SensorOption[];
  sensors: SensorOption[];
  disabled: boolean;
  secondary?: boolean;
  onChange: (value: SensorRef | null) => void;
}) {
  const deviceSensors = sensors.filter((entry) => entry.deviceId === value?.deviceId);
  return (
    <fieldset class="pult-temperature-settings-fields">
      <legend>{secondary ? 'Второй датчик' : 'Первый датчик'}</legend>
      <label>
        Контроллер
        <select
          data-pult-temperature-device={secondary ? undefined : true}
          data-pult-temperature-device-secondary={secondary ? true : undefined}
          value={value?.deviceId || ''}
          disabled={disabled}
          onChange={(event) => {
            const id = event.currentTarget.value;
            const options = sensors.filter((entry) => entry.deviceId === id);
            const unused = options.find(
              (entry) => id !== other?.deviceId || entry.itemId !== other.itemId,
            );
            onChange(reference(unused ?? options[0]));
          }}
        >
          <option value="">Не выбран</option>
          {devices.map((entry) => (
            <option key={entry.deviceId} value={entry.deviceId}>
              {entry.deviceName}
              {entry.online ? '' : ' · не в сети'}
            </option>
          ))}
        </select>
      </label>
      <label>
        Датчик
        <select
          data-pult-temperature-sensor={secondary ? undefined : true}
          data-pult-temperature-sensor-secondary={secondary ? true : undefined}
          value={value?.itemId || ''}
          disabled={disabled || !value}
          onChange={(event) => {
            if (value) onChange({ deviceId: value.deviceId, itemId: event.currentTarget.value });
          }}
        >
          {!deviceSensors.length && <option value="">Не выбран</option>}
          {deviceSensors.map((entry) => (
            <option key={entry.itemId} value={entry.itemId}>
              {entry.itemName}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  );
}

/** @brief Собирает варианты источников температуры из доступных каналов. */
const optionsFrom = (entries: PultEntry[]): SensorOption[] =>
  entries
    .filter((entry) => entry.kind === 'meteo')
    .map((entry) => ({
      deviceId: entry.device.id,
      deviceName: deviceName(entry.device),
      itemId: text(entry.item.id),
      itemName: text(entry.item.name, 'Датчик температуры'),
      online: entry.device.online && entry.device.status === 'online',
    }));

/** @brief Ограничивает ожидание даже если браузер после сна не завершил отменённый запрос. */
async function requestSettings(
  options: RequestInit,
  controller: AbortController,
): Promise<PultSettingsView> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new ApiError(
          'Хаб не ответил вовремя. Загрузите актуальные настройки и повторите выбор.',
          0,
        ),
      );
      controller.abort();
    }, 8000);
  });
  try {
    return await Promise.race([
      api<PultSettingsView>('/pult/settings', { ...options, signal: controller.signal }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** @brief Опрос телеметрии обновляет список устройств, сохраняя начатый пользователем выбор. */
export function TemperatureSettings({
  entries,
  settings,
  onSaved,
  onClose,
}: TemperatureSettingsProps) {
  const [base, setBase] = useState<PultSettingsView | null>(null);
  const [first, setFirst] = useState<SensorRef | null>(null);
  const [second, setSecond] = useState<SensorRef | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const alive = useRef(true);
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const remembered = useRef<SensorOption[]>([...optionsFrom(entries), ...savedOptions(settings)]);

  // Keep even a removed source visible while the editor is open, including its saved name.
  const choices = [
    ...optionsFrom(entries),
    ...remembered.current.map((entry) => ({ ...entry, online: false })),
    ...savedOptions(base),
  ];
  const sensorMap = new Map<string, SensorOption>();
  for (const entry of choices) {
    const key = `${entry.deviceId}/${entry.itemId}`;
    if (!sensorMap.has(key)) sensorMap.set(key, entry);
  }
  const sensors = [...sensorMap.values()];
  remembered.current = sensors;
  const deviceMap = new Map<string, SensorOption>();
  for (const entry of sensors)
    if (!deviceMap.has(entry.deviceId)) deviceMap.set(entry.deviceId, entry);
  const devices = [...deviceMap.values()];
  const duplicate =
    first && second && first.deviceId === second.deviceId && first.itemId === second.itemId;
  const blocked = loading || saving || !base || conflict || Boolean(duplicate);

  /** @brief Обновляет исходную ревизию и выбранную пару датчиков. */
  function acceptDraft(value: PultSettingsView) {
    setBase(value);
    setFirst(reference(value.temperatureSource));
    setSecond(reference(value.secondaryTemperatureSource));
    setConflict(false);
  }

  /** @brief Загружает настройки сводки с отменой предыдущего запроса. */
  async function load() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const current = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const value = await requestSettings({}, controller);
      if (!alive.current || current !== generation.current) return;
      acceptDraft(value);
    } catch (failure) {
      if (!alive.current || current !== generation.current) return;
      setError(
        failure instanceof Error ? failure.message : 'Не удалось загрузить настройки пульта.',
      );
    } finally {
      if (alive.current && current === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      generation.current++;
      request.current?.abort();
    };
  }, []);

  /** @brief Отправляет обе привязки датчиков с общей ревизией настроек. */
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!base || blocked) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    const current = ++generation.current;
    setSaving(true);
    setError('');
    try {
      const value = await requestSettings(
        {
          method: 'PUT',
          ...jsonBody({
            baseRevision: base.revision,
            temperatureSource: first,
            // Older hubs accept only the first field. Explicit null clears a saved second choice.
            ...((second || base.secondaryTemperatureSource) && {
              secondaryTemperatureSource: second,
            }),
          }),
        },
        controller,
      );
      if (!alive.current || current !== generation.current) return;
      onSaved(value);
      onClose();
    } catch (failure) {
      if (!alive.current || current !== generation.current) return;
      if (failure instanceof ApiError && failure.status === 409) {
        setConflict(true);
        setError(
          'Выбор уже изменён на другом устройстве. Загрузите актуальные настройки перед сохранением.',
        );
        try {
          const latest = await requestSettings({}, controller);
          if (alive.current && current === generation.current) setBase(latest);
        } catch {
          // The draft remains intact; the explicit reload action can retry the read.
        }
      } else {
        const message =
          failure instanceof Error ? failure.message : 'Не удалось сохранить настройки пульта.';
        setError(
          second &&
            !base.secondaryTemperatureSource &&
            failure instanceof ApiError &&
            failure.status === 400
            ? message + ' Для выбора двух датчиков убедитесь, что хаб обновлён.'
            : message,
        );
      }
    } finally {
      if (alive.current && current === generation.current) setSaving(false);
    }
  }

  return (
    <section
      class="pult-temperature-settings"
      id="pult-temperature-settings"
      data-pult-temperature-settings
      aria-labelledby="pult-temperature-settings-title"
    >
      <div class="pult-temperature-settings-heading">
        <span class="pult-temperature-settings-icon">
          <Icon name="thermometer" />
        </span>
        <div>
          <h3 id="pult-temperature-settings-title">Температура на главной</h3>
          <p>Выберите один или два датчика, например в гостиной и на улице.</p>
        </div>
      </div>
      <form onSubmit={save} aria-busy={loading || saving}>
        <SensorFields
          value={first}
          other={second}
          devices={devices}
          sensors={sensors}
          disabled={loading || saving}
          onChange={setFirst}
        />
        <SensorFields
          secondary
          value={second}
          other={first}
          devices={devices}
          sensors={sensors}
          disabled={loading || saving}
          onChange={setSecond}
        />
        {duplicate && (
          <p class="pult-temperature-settings-error" role="alert">
            Этот датчик уже выбран. Выберите другой или уберите один из контроллеров.
          </p>
        )}
        {loading ? (
          <p class="pult-temperature-settings-status" role="status">
            Загружаем настройки…
          </p>
        ) : null}
        {error ? (
          <p class="pult-temperature-settings-error" role="alert">
            {error}
          </p>
        ) : null}
        <div class="pult-temperature-settings-actions">
          {conflict || (!loading && Boolean(error)) ? (
            <button
              type="button"
              class="pult-temperature-reload"
              data-pult-temperature-reload
              onClick={() => void load()}
              disabled={loading || saving}
            >
              <Icon name="refresh" />
              {base ? 'Загрузить актуальные настройки' : 'Повторить загрузку'}
            </button>
          ) : null}
          <button
            type="button"
            class="pult-temperature-cancel"
            data-pult-temperature-cancel
            onClick={onClose}
            disabled={saving}
          >
            Отмена
          </button>
          <button
            type="submit"
            class="pult-temperature-save"
            data-pult-temperature-save
            disabled={blocked}
          >
            <Icon name="check" />
            {saving ? 'Сохраняем…' : 'Сохранить'}
          </button>
        </div>
      </form>
    </section>
  );
}
