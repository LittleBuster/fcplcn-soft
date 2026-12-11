/** @file Показания и управление отдельной розеткой, лампой, датчиком или термостатом. */

import type { ComponentChildren } from 'preact';
import type {
  ControllerKind,
  ControllerView,
  DeviceView,
  WritableControllerKind,
} from '../../../shared/types.js';
import { isNtcSensor, securitySensorPresentation } from '../../../shared/controller-items.js';
import { IrrigationCard } from './irrigation-card';
import { LeakCard } from './leak-card';
import { TankCard } from './tank-card';
import { MeteoHistoryButton } from '../features/meteo/history-button';
import { ThermostatHistoryButton } from '../features/thermostat-history/history-button';
import { Icon, type IconName } from '../icons';
import { number, temperature, text, type Row } from '../model';
import type { CommandAction, ConfigureIrrigation } from './types';

export function SecurityZoneCard({
  device,
  module,
  item,
  connected,
  children,
}: {
  device: DeviceView;
  module: ControllerView;
  item: Row;
  connected: boolean;
  children?: ComponentChildren;
}) {
  const id = text(item.id);
  const name = text(item.name, id);
  const { icon, label } = securitySensorPresentation(item.sensorType);
  const fresh = connected && device.online && device.status === 'online' && module.fresh;
  const known = fresh && item.available === true && typeof item.active === 'boolean';
  const active = known && item.active === true;
  const latched =
    fresh && module.data.enabled === true && module.data.armed === true && item.latched === true;
  const state = active || latched ? 'alarm' : known ? 'normal' : 'unknown';
  const caption = !fresh
    ? 'Нет свежих данных'
    : active
      ? 'Сработка'
      : latched
        ? 'Сработал ранее'
        : known
          ? 'Норма'
          : 'Нет данных входа';

  return (
    <article
      class={`equipment-card tone-security state-${state}`}
      data-item-id={id}
      data-controller-kind="security"
    >
      <div class="equipment-visual" role="group" aria-label={`${name}: ${caption}`}>
        <Icon name={icon} className="equipment-icon" />
        <span class="equipment-state">{caption}</span>
      </div>
      <div class="equipment-copy">
        <h3>{name}</h3>
        <span class="port-label">{text(item.inputId)}</span>
        <p>{label}</p>
        {fresh && text(item.error) ? <p class="inline-error">{text(item.error)}</p> : null}
        {children}
      </div>
    </article>
  );
}

/** Показывает собственную иконку канала; активное состояние требует свежего подтверждения PLC. */
export function ItemCard({
  device,
  kind,
  module,
  item,
  pending,
  connected,
  controlsBlocked,
  onCommand,
  configureIrrigation,
}: {
  device: DeviceView;
  kind: ControllerKind;
  module: ControllerView;
  item: Row;
  pending: boolean;
  connected: boolean;
  controlsBlocked: boolean;
  onCommand: CommandAction;
  configureIrrigation?: ConfigureIrrigation;
}) {
  if (kind === 'security') {
    return <SecurityZoneCard device={device} module={module} item={item} connected={connected} />;
  }
  if (kind === 'leaks')
    return (
      <LeakCard
        device={device}
        module={module}
        item={item}
        connected={connected}
        controlsBlocked={controlsBlocked}
      />
    );
  if (kind === 'tanks' || kind === 'irrigation') {
    const Card = kind === 'tanks' ? TankCard : IrrigationCard;
    return (
      <Card
        device={device}
        module={module}
        item={item}
        pending={pending}
        connected={connected}
        controlsBlocked={controlsBlocked}
        configureIrrigation={configureIrrigation}
        onCommand={onCommand}
      />
    );
  }
  const id = text(item.id);
  const name = text(item.name, id);
  const fresh = module.fresh && device.online && device.status === 'online' && connected;
  const enabled = module.data.enabled === true;

  // Тип канала определяет иконку и смысл значения, но не заменяет проверку свежести.
  const sensor = kind === 'meteo';
  const humidity = number(item.humidityPct);
  const withHumidity = sensor && (item.sensorType === 'dht22' || humidity !== null);
  const modbus = sensor && item.sensorType === 'modbus_rtu';
  const thermistor = sensor && isNtcSensor(item);
  const thermostat = kind === 'thermostats';
  const known = fresh && item.available === true;
  const active = known && (sensor || item.actual === true);
  const icon: IconName =
    kind === 'lights'
      ? 'light'
      : kind === 'sockets'
        ? 'socket'
        : thermostat
          ? item.mode === 'cooling'
            ? 'cooling'
            : 'heating'
          : thermistor
            ? 'thermistor'
            : withHumidity
              ? 'weather'
              : 'thermometer';
  const state = !known ? 'unknown' : active ? 'on' : 'off';
  const value = thermostat ? item.enabled === true : item.actual === true;

  // Кнопка доступна только при свежем состоянии и отсутствии конкурирующей операции.
  const canCommand =
    !sensor &&
    fresh &&
    enabled &&
    !pending &&
    !controlsBlocked &&
    (thermostat ? typeof item.enabled === 'boolean' : known && typeof item.actual === 'boolean');
  const caption = !fresh
    ? 'Нет свежих данных'
    : sensor
      ? known
        ? withHumidity
          ? 'Температура и влажность'
          : 'Температура'
        : 'Датчик недоступен'
      : thermostat
        ? value
          ? item.actual === true
            ? item.mode === 'cooling'
              ? 'Охлаждение'
              : 'Нагрев'
            : 'Поддержание'
          : 'Выключен'
        : !known
          ? 'Выход недоступен'
          : active
            ? 'Включено'
            : 'Выключено';
  const art = (
    <>
      <Icon name={icon} className="equipment-icon" />
      {sensor || thermostat ? (
        <div class="reading">
          <strong>{fresh && item.available === true ? temperature(item.temperatureC) : '—'}</strong>
          <span>°C</span>
        </div>
      ) : null}
      {sensor && humidity !== null && known ? (
        <div class="humidity">
          Влажность <b>{humidity.toLocaleString('ru-RU')} %</b>
        </div>
      ) : null}
      <span class="equipment-state">{pending ? 'Ожидаем подтверждения…' : caption}</span>
    </>
  );

  return (
    <article
      class={`equipment-card tone-${kind} state-${state}`}
      data-item-id={id}
      data-controller-kind={kind}
    >
      {sensor ? (
        <div class="equipment-visual" role="group" aria-label={`${name}: ${caption}`}>
          {art}
        </div>
      ) : (
        <button
          class="equipment-visual"
          onClick={() => {
            if (canCommand) void onCommand(device.id, kind as WritableControllerKind, id, !value);
          }}
          disabled={!canCommand}
          aria-label={`${value ? 'Выключить' : 'Включить'} ${name}`}
          aria-pressed={
            fresh && typeof (thermostat ? item.enabled : item.actual) === 'boolean'
              ? value
              : 'mixed'
          }
          aria-busy={pending}
        >
          {art}
          <span class="visual-action">
            {pending ? <Icon name="refresh" /> : <Icon name="power" />}
          </span>
        </button>
      )}
      <div class="equipment-copy">
        <h3>{name}</h3>
        <span class="port-label">
          {modbus ? 'RS-485' : text(sensor ? item.portId : item.relayId)}
        </span>
        {thermostat ? (
          <div class="thermo-target">
            <span>
              Уставка <b>{temperature(item.setpointC)} °C</b>
            </span>
            <span>
              Гистерезис <b>{number(item.hysteresisC) ?? '—'}°</b>
            </span>
          </div>
        ) : null}
        <p>
          {sensor
            ? item.sensorType === 'dht22'
              ? 'DHT22'
              : thermistor
                ? modbus
                  ? 'NTC-10K · RS-485'
                  : 'NTC-10K'
                : modbus
                  ? 'Modbus RTU'
                  : 'DS18B20 · OneWire'
            : thermostat
              ? item.mode === 'cooling'
                ? 'Автономное охлаждение'
                : 'Автономный нагрев'
              : text(item.inputId)
                ? `Кнопка ${text(item.inputId)}`
                : 'Управление из веба и хаба'}
        </p>
        {sensor ? <MeteoHistoryButton deviceId={device.id} sensorId={id} name={name} /> : null}
        {thermostat ? (
          <ThermostatHistoryButton deviceId={device.id} thermostatId={id} name={name} />
        ) : null}
        {fresh && text(item.error) ? <p class="inline-error">{text(item.error)}</p> : null}
      </div>
    </article>
  );
}
