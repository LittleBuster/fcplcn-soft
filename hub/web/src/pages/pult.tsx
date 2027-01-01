/**
 * @file pult.tsx
 * @brief Домашний пульт для планшета: плитки оборудования и сценариев дома.
 */
import { useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../shared/types.js';
import type { PultSettingsView } from '../../../shared/pult.js';
import type { CommandAction, ConfigureIrrigation } from '../components/types';
import { deviceName } from '../model';
import { Icon } from '../icons';
import { CamerasPage } from '../features/cameras/page';
import { PultControlTile } from '../features/pult/control-tile';
import { PultEquipmentFilters } from '../features/pult/equipment-filters';
import { PultMonitoringTile } from '../features/pult/monitoring-tile';
import { PultSecurityTile } from '../features/pult/security-summary';
import { TileGrid } from '../features/pult/tile-grid';
import { useTileLayout } from '../features/pult/use-tile-layout';
import { moveTile, orderedTiles } from '../features/pult/layout.mts';
import type { Notice } from '../app/types';
import { PultScenes, type PultSceneActions } from '../features/pult/scenes';
import type { SceneGroup } from '../features/scenes/types';
import { PultSummary } from '../features/pult/summary';
import { pultEntries, pultIcons, dashboardTiles, type PultFilter } from '../features/pult/model';
import '../styles/pult.css';

interface PultPageProps extends PultSceneActions {
  sceneGroup: SceneGroup | null;
  onSelectSceneGroup: (group: SceneGroup | null) => void;
  camerasOpen: boolean;
  onSelectCameras: () => void;
  hubAvailable: boolean;
  snapshot: HubSnapshot;
  pending: Set<string>;
  connected: boolean;
  controlsBlocked: boolean;
  onCommand: CommandAction;
  configureIrrigation?: ConfigureIrrigation;
  openDevice: (id: string) => void;
  onPultSettingsSaved: (value: PultSettingsView) => void;
  onNotice: (notice: Notice) => void;
}

/** @brief Читает тот же снимок и использует тот же подтверждаемый командный путь, что панель PLC. */
export function PultPage({
  snapshot,
  pending,
  connected,
  controlsBlocked,
  onCommand,
  configureIrrigation,
  openDevice,
  onPultSettingsSaved,
  onNotice,
  sceneGroup,
  onSelectSceneGroup,
  camerasOpen,
  onSelectCameras,
  onRun,
  onSchedule,
  onSaved,
  onDeleted,
  hubAvailable,
}: PultPageProps) {
  const [selectedRoom, setRoom] = useState('');
  const [filter, setFilter] = useState<PultFilter>('all');
  const layout = useTileLayout(onNotice);
  const controlEntries = pultEntries(snapshot);
  const entries = dashboardTiles(snapshot, controlEntries);
  const rooms = [...new Set(entries.map(({ entry }) => entry.room))];
  // Удалённое помещение не оставляет пульт в невидимом устаревшем фильтре.
  const room = rooms.includes(selectedRoom) ? selectedRoom : '';
  const roomEntries = entries.filter(({ entry }) => !room || entry.room === room);
  const visible = orderedTiles(
    roomEntries.filter(({ entry }) => filter === 'all' || entry.kind === filter),
    layout.order,
  );
  const showingEquipment = !sceneGroup && !camerasOpen;
  const irrigationDevices =
    (filter === 'irrigation' || (filter === 'all' && !entries.length)) &&
    configureIrrigation &&
    connected
      ? snapshot.devices.filter(
          (device) =>
            device.online &&
            device.management?.supported &&
            device.controllers.irrigation &&
            (!room || (device.room || deviceName(device)) === room),
        )
      : [];

  /** @brief Обновляет фильтр помещений и возвращает пульт к оборудованию. */
  function selectRoom(value: string) {
    setRoom(value);
    if (!showingEquipment) onSelectSceneGroup(null);
  }

  return (
    <div class={`pult-page${showingEquipment ? ' pult-equipment' : ''}`} data-pult>
      <PultSummary
        snapshot={snapshot}
        entries={controlEntries}
        connected={connected}
        onPultSettingsSaved={onPultSettingsSaved}
      />
      <nav class="pult-rooms" aria-label="Разделы пульта">
        <button
          type="button"
          class={showingEquipment && !room ? 'active' : ''}
          aria-pressed={showingEquipment && !room}
          data-pult-room="all"
          onClick={() => selectRoom('')}
        >
          <Icon name="home" />
          Весь дом
        </button>
        <button
          type="button"
          class={sceneGroup ? 'active' : ''}
          aria-pressed={Boolean(sceneGroup)}
          data-pult-tab="scenes"
          onClick={() => onSelectSceneGroup(sceneGroup ?? 'instant')}
        >
          <Icon name="scenes" />
          Сценарии
        </button>
        <button
          type="button"
          class={camerasOpen ? 'active' : ''}
          aria-pressed={camerasOpen}
          data-pult-tab="cameras"
          onClick={onSelectCameras}
        >
          <Icon name="camera" />
          Камеры
        </button>
        {rooms.map((value) => (
          <button
            key={value}
            type="button"
            class={showingEquipment && room === value ? 'active' : ''}
            aria-pressed={showingEquipment && room === value}
            data-pult-room={value}
            onClick={() => selectRoom(value)}
          >
            {value}
          </button>
        ))}
      </nav>
      {camerasOpen ? (
        <CamerasPage compact />
      ) : sceneGroup ? (
        <PultScenes
          group={sceneGroup}
          onSelectGroup={onSelectSceneGroup}
          snapshot={snapshot.scenes}
          devices={snapshot.devices}
          connected={connected}
          hubAvailable={hubAvailable}
          manualBusy={controlsBlocked || pending.size > 0}
          onRun={onRun}
          onSchedule={onSchedule}
          onSaved={onSaved}
          onDeleted={onDeleted}
        />
      ) : (
        <>
          <div class="pult-equipment-bar">
            <div
              class="pult-section-heading"
              data-layout-ready={layout.ready}
              data-tile-count={visible.length}
            >
              <h2>{room || 'Управление домом'}</h2>
              <span>
                {visible.length}{' '}
                {visible.length === 1
                  ? 'устройство'
                  : visible.length >= 2 && visible.length <= 4
                    ? 'устройства'
                    : 'устройств'}
              </span>
            </div>
            <PultEquipmentFilters
              entries={roomEntries.map(({ entry }) => entry)}
              filter={filter}
              onSelect={setFilter}
            />
            {visible.length > 0 && (
              <div class="tile-pager" role="group" aria-label="Страницы устройств" />
            )}
          </div>
          {visible.length ? (
            <TileGrid
              key={JSON.stringify([room, filter])}
              tiles={visible}
              filtered={Boolean(room) || filter !== 'all'}
              saving={layout.saving}
              move={(from, to) => {
                const next = moveTile(layout.order, entries, visible, from, to);
                return Boolean(next && layout.save(next));
              }}
              draw={({ entry }) =>
                entry.kind === 'security' ? (
                  <PultSecurityTile
                    key={entry.key}
                    entry={entry}
                    connected={connected && hubAvailable}
                    openDevice={openDevice}
                  />
                ) : entry.kind === 'power' || entry.kind === 'heating' ? (
                  <PultMonitoringTile
                    key={entry.key}
                    entry={entry}
                    connected={connected && hubAvailable}
                    openDevice={openDevice}
                  />
                ) : (
                  <PultControlTile
                    key={entry.key}
                    entry={entry}
                    pending={pending.has(`${entry.device.id}/${entry.kind}`)}
                    connected={connected}
                    controlsBlocked={controlsBlocked}
                    configureIrrigation={configureIrrigation}
                    onCommand={onCommand}
                    openDevice={openDevice}
                  />
                )
              }
            />
          ) : (
            <section class="pult-empty" role="status">
              <Icon name={pultIcons[filter]} />
              <h3>
                {filter === 'irrigation'
                  ? 'Правил полива пока нет'
                  : entries.length
                    ? 'Здесь пока нет устройств'
                    : 'Дом готов к подключению'}
              </h3>
              <p>
                {irrigationDevices.length
                  ? 'Выберите PLC для настройки первого правила полива.'
                  : entries.length
                    ? 'Выберите другое помещение или вид оборудования.'
                    : 'Настроенное на ПЛК оборудование появится на пульте автоматически.'}
              </p>
              {irrigationDevices.map((device) => (
                <button
                  key={device.id}
                  type="button"
                  class="button secondary small"
                  onClick={() => configureIrrigation?.(device.id)}
                >
                  <Icon name="settings" />
                  {deviceName(device)} · Добавить правило
                </button>
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
