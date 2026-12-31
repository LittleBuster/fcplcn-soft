/**
 * @file device-detail.tsx
 * @brief Страница PLC: его оборудование, имя, помещение и иллюстрация.
 */
import type { ComponentChildren, ComponentType } from 'preact';
import { useRef, useState } from 'preact/hooks';
import type { DeviceView } from '../../../shared/types.js';
import {
  DEFAULT_DEVICE_ILLUSTRATION,
  type DeviceIllustrationId,
} from '../../../shared/device-art.js';
import { plcBoardLabel } from '../board-illustration';
import { Icon } from '../icons';
import { DeviceArt } from '../device-art';
import { IllustrationPicker } from '../illustration-picker';
import { HeatingHistoryButton } from '../features/heating-history/history-button';
import { MeteoHistoryButton } from '../features/meteo/history-button';
import { ThermostatHistoryButton } from '../features/thermostat-history/history-button';
import { canConfigure, canManageSecurity } from '../portal';
import {
  configuredHeating,
  type DeviceModuleKind,
  deviceName,
  kinds,
  moduleIcons,
  rows,
  statusText,
  text,
  time,
  titles,
  uptime,
} from '../model';
import { Badge, Empty } from './common';
import { ItemCard } from './equipment-card';
import { SecurityPanel } from './security-panel';
import { SecurityZoneGrid } from './security-zone-grid';
import type { CommandAction, ConfigureIrrigation } from './types';

/** @brief Объединяет управление оборудованием, сведения о PLC и черновики имени и иллюстрации. */
export function DeviceDetail({
  device,
  filter,
  setFilter,
  pending,
  connected,
  onCommand,
  configureIrrigation,
  onRename,
  controlsBlocked = false,
  onConfigure,
  unlinkAction,
  onSecurityTouch,
  moduleGrid,
  renderItem,
  heatingTile,
}: {
  device: DeviceView;
  filter: DeviceModuleKind | 'all';
  setFilter: (kind: DeviceModuleKind | 'all') => void;
  pending: Set<string>;
  connected: boolean;
  onCommand: CommandAction;
  configureIrrigation?: ConfigureIrrigation;
  onRename: (
    deviceId: string,
    name: string,
    room: string,
    illustrationId?: DeviceIllustrationId,
  ) => Promise<void>;
  controlsBlocked?: boolean;
  onConfigure?: () => void;
  unlinkAction?: ComponentChildren;
  onSecurityTouch?: (deviceId: string) => Promise<void>;
  /** @brief Home uses one paged grid for the current filter, including «Все». */
  moduleGrid?: ComponentType<{ class: string; children: ComponentChildren }>;
  renderItem?: Parameters<typeof SecurityZoneGrid>[0]['renderItem'];
  heatingTile?: ComponentChildren;
}) {
  const Grid = moduleGrid ?? 'div';
  const [editing, setEditing] = useState(false);
  const [artEditing, setArtEditing] = useState(false);
  const artTrigger = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState(device.name);
  const [room, setRoom] = useState(device.room);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const heating = configuredHeating(device);
  const channels = kinds.flatMap((kind) => {
    const module = device.controllers[kind];
    return module
      ? [
          {
            kind,
            module,
            items: rows(module.data.items),
            busy: pending.has(`${device.id}/${kind}`),
          },
        ]
      : [];
  });
  type Group =
    | (typeof channels)[number]
    | {
        kind: 'heating';
        module: NonNullable<typeof heating>;
        items: [ComponentChildren];
      };
  const modules: Group[] = [...channels];
  if (heating && heatingTile) {
    const index = modules.findIndex(({ kind }) => kind === 'thermostats');
    modules.splice(index < 0 ? modules.length : index + 1, 0, {
      kind: 'heating',
      module: heating,
      items: [heatingTile],
    });
  }
  const total = modules.reduce((count, group) => count + group.items.length, 0);

  /** @brief Чередует типы оборудования, сохраняя порядок каналов внутри каждого модуля. */
  function equipment(groups: typeof modules) {
    const entries = groups.flatMap((group) => group.items.map((_, index) => ({ group, index })));
    // Чередуем типы в общем списке, сохраняя порядок элементов каждого модуля.
    if (groups.length > 1) entries.sort((a, b) => a.index - b.index);

    /** @brief Размещает выбранные каналы и зоны охраны в общей сетке. */
    function renderGrid(zones: ComponentChildren[] = []) {
      return (
        <Grid class="equipment-grid">
          {entries.map(({ group, index }) => {
            if (group.kind === 'heating') return group.items[0];
            const { kind, module, items, busy } = group;
            const item = items[index];
            if (kind === 'security') return zones[index];
            const id = text(item.id);
            const name = text(item.name, id);
            const history =
              kind === 'meteo' ? (
                <MeteoHistoryButton
                  deviceId={device.id}
                  sensorId={id}
                  name={name}
                  iconOnly={!!renderItem}
                />
              ) : kind === 'thermostats' ? (
                <ThermostatHistoryButton
                  deviceId={device.id}
                  thermostatId={id}
                  name={name}
                  iconOnly={!!renderItem}
                />
              ) : null;
            const card = (
              <ItemCard
                key={`${kind}/${id}`}
                history={renderItem ? null : history}
                device={device}
                kind={kind}
                module={module}
                item={item}
                pending={busy}
                connected={connected}
                controlsBlocked={controlsBlocked}
                configureIrrigation={configureIrrigation}
                onCommand={onCommand}
              />
            );
            return renderItem ? renderItem(kind, item, card, history) : card;
          })}
        </Grid>
      );
    }

    const security = groups.find((group) => group.kind === 'security');
    if (security?.kind !== 'security' || !security.items.length) return renderGrid();
    return (
      <SecurityZoneGrid
        key={device.id}
        device={device}
        module={security.module}
        items={security.items}
        connected={connected}
        editable={filter === 'security'}
        renderGrid={renderGrid}
        renderItem={renderItem}
      />
    );
  }

  return (
    <>
      <section
        class="device-detail-banner panel"
        data-device-illustration={device.illustrationId || DEFAULT_DEVICE_ILLUSTRATION}
      >
        <div class="detail-board">
          <DeviceArt id={device.illustrationId} boardId={device.boardId} />
        </div>
        <div class="detail-identity">
          <div class="eyebrow">{device.room || 'Без помещения'}</div>
          <h2>{deviceName(device)}</h2>
          <p>{device.id}</p>
          <div class="detail-tags">
            <Badge tone={device.status === 'online' ? 'green' : 'muted'}>
              {statusText(device)}
            </Badge>
            <span>{plcBoardLabel(device.boardId) || 'Профиль не получен'}</span>
          </div>
        </div>
        <div class="detail-actions">
          {heating && !heatingTile && (
            <HeatingHistoryButton deviceId={device.id} name={deviceName(device)} />
          )}
          <button
            class="button secondary small"
            hidden={!canConfigure}
            onClick={() => {
              if (!editing) {
                setName(device.name);
                setRoom(device.room);
              }
              setEditing(!editing);
              setArtEditing(false);
            }}
          >
            <Icon name="room" />
            Имя и помещение
          </button>
          {canConfigure ? (
            <button
              ref={artTrigger}
              type="button"
              class="button secondary small"
              data-edit-illustration={device.id}
              aria-haspopup="dialog"
              onClick={() => {
                setArtEditing(true);
                setEditing(false);
              }}
            >
              <Icon name="image" />
              Картинка
            </button>
          ) : null}
          {onConfigure ? (
            <button class="button small" data-plc-configure={device.id} onClick={onConfigure}>
              <Icon name="settings" />
              Настроить PLC
            </button>
          ) : null}
          {unlinkAction}
        </div>
      </section>
      {artEditing && canConfigure ? (
        <IllustrationPicker
          key={device.id}
          value={device.illustrationId}
          boardId={device.boardId}
          onClose={() => {
            setArtEditing(false);
            artTrigger.current?.focus({ preventScroll: true });
          }}
          onSave={(id) => onRename(device.id, device.name || device.id, device.room, id)}
        />
      ) : null}
      {editing && canConfigure ? (
        <form
          class="device-edit panel"
          onSubmit={async (event) => {
            event.preventDefault();
            if (saving) return;
            setSaving(true);
            setFormError('');
            try {
              await onRename(device.id, name.trim(), room.trim());
              setEditing(false);
            } catch (error) {
              setFormError(error instanceof Error ? error.message : 'Не удалось сохранить');
            } finally {
              setSaving(false);
            }
          }}
        >
          <label>
            Название
            <input
              value={name}
              onInput={(event) => setName(event.currentTarget.value)}
              maxLength={64}
              placeholder={device.id}
              required
            />
          </label>
          <label>
            Помещение
            <input
              value={room}
              onInput={(event) => setRoom(event.currentTarget.value)}
              maxLength={64}
              placeholder="Например, гостиная"
            />
          </label>
          <button class="button" disabled={saving}>
            {saving ? 'Сохраняем…' : 'Сохранить'}
          </button>
          {formError ? (
            <p class="inline-error" role="alert">
              {formError}
            </p>
          ) : null}
        </form>
      ) : null}
      <div class="device-info-strip">
        <span>
          <Icon name="clock" />
          Работает {uptime(device.uptimeSec)}
        </span>
        <span>
          Прошивка <b>{device.firmwareVersion || '—'}</b>
        </span>
        <span>
          Последний пакет <b>{time(device.lastSeenAt)}</b>
        </span>
      </div>
      <nav class="module-tabs" aria-label="Контроллеры PLC">
        <button
          class={filter === 'all' ? 'active' : ''}
          onClick={() => setFilter('all')}
          data-module-tab="all"
          aria-pressed={filter === 'all'}
        >
          <Icon name={moduleGrid ? 'room' : 'settings'} />
          {moduleGrid ? 'Все' : 'Все модули'}
          {moduleGrid && <span>{total}</span>}
        </button>
        {modules.map(({ kind, items }) => (
          <button
            key={kind}
            class={filter === kind ? 'active' : ''}
            onClick={() => setFilter(kind)}
            data-module-tab={kind}
            aria-pressed={filter === kind}
          >
            <Icon name={moduleIcons[kind]} />
            {titles[kind]}
            <span>{kind === 'security' && !moduleGrid ? '' : items.length}</span>
          </button>
        ))}
      </nav>
      {!modules.length ? (
        <Empty
          icon="link"
          title="Ожидаем данные модулей"
          detail="PLC появится на панели после подключения к локальному MQTT-брокеру и публикации состояний."
        />
      ) : moduleGrid && filter === 'all' ? (
        <section class="controller-section" key="all" data-module="all">
          {total ? (
            equipment(modules)
          ) : (
            <div class="empty-module">На этом ПЛК пока нет настроенных устройств.</div>
          )}
        </section>
      ) : (
        modules
          .filter(({ kind }) => filter === 'all' || filter === kind)
          .map((group) => {
            const { kind, module, items } = group;
            const enabled = kind === 'heating' ? module.enabled : module.data.enabled === true;
            const fresh =
              module.fresh &&
              (kind !== 'heating' || (connected && device.online && device.status === 'online'));
            return (
              <section class="controller-section" key={kind} data-module={kind}>
                <div class="section-heading">
                  <h2>
                    <Icon name={moduleIcons[kind]} />
                    {titles[kind]}
                  </h2>
                  {kind === 'irrigation' &&
                  configureIrrigation &&
                  connected &&
                  device.online &&
                  device.management?.supported ? (
                    <button
                      type="button"
                      class="button secondary small"
                      onClick={() => configureIrrigation(device.id)}
                    >
                      <Icon name="settings" />
                      {items.length ? 'Настроить полив' : 'Добавить правило полива'}
                    </button>
                  ) : null}
                  <Badge tone={fresh && enabled ? 'green' : 'muted'}>
                    {!fresh ? 'Данные устарели' : enabled ? 'Модуль включён' : 'Модуль выключен'}
                  </Badge>
                </div>
                {kind === 'security' ? (
                  <SecurityPanel
                    device={device}
                    module={module}
                    pending={group.busy}
                    connected={connected}
                    controlsBlocked={controlsBlocked || !canManageSecurity}
                    onCommand={onCommand}
                    onSecurityTouch={onSecurityTouch}
                  />
                ) : null}
                {!items.length ? (
                  <div class="empty-module">
                    {kind === 'security'
                      ? 'Датчики охраны ещё не настроены на PLC.'
                      : 'В этом модуле пока нет настроенных устройств.'}
                  </div>
                ) : (
                  equipment([group])
                )}
              </section>
            );
          })
      )}
      <div class="autonomy-note">
        <Icon name="shield" />
        <p>
          Терморегулирование, кнопки и охрана выполняются на самом PLC. Потеря связи с хабом не
          останавливает его автономные функции.
        </p>
      </div>
    </>
  );
}
