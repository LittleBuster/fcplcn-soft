/**
 * @file controller-sheet.tsx
 * @brief Live controller modules and device settings.
 */
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { CameraSecurityBindings } from '../../hub/shared/cameras';
import type { ControllerKind, DeviceView, HubSnapshot } from '../../hub/shared/types';
import { ActionNotice } from '../../hub/web/src/app/notices';
import type { HubNavigation } from '../../hub/web/src/hooks/use-hub-navigation';
import { Icon } from '../../hub/web/src/icons';
import { HeatingHistoryButton } from '../../hub/web/src/features/heating-history/history-button';
import type { HeatingMonitoring } from '../../hub/web/src/features/pult/model';
import { showHeating, HeatingTemperatures } from '../../hub/web/src/features/pult/monitoring-tile';
import {
  configuredHeating,
  deviceName,
  moduleIcons,
  text,
  titles,
  type DeviceModuleKind,
  type Row,
} from '../../hub/web/src/model';
import { DevicePage } from '../../hub/web/src/pages/device';
import { Collection, Sheet } from './collection';
import type { PanelSession, usePanelData } from './panels';
import { canConfigure } from './panel-bridge';
import { PLCEditor, type PLCSection } from './panels-editor';
import './controller-sheet.css';

type PanelData = ReturnType<typeof usePanelData>;

/** @brief Arrange controller items within a paged grid. */
function ModuleGrid({ children }: { children: ComponentChildren }) {
  return (
    <Collection label="Оборудование" className="equipment-grid" twoRowHeight={380}>
      {children}
    </Collection>
  );
}

/** @brief Arrange security sensors and the house alarm controls. */
function SecurityGrid({ children }: { children: ComponentChildren }) {
  return (
    <Collection label="Датчики охраны" className="equipment-grid" twoRowHeight={300}>
      {children}
    </Collection>
  );
}

/** @brief Display boiler automation and heating demand. */
function HeatingCard({ module, fresh }: { module: HeatingMonitoring; fresh: boolean }) {
  const { tone, caption, detail } = showHeating(module, fresh);
  return (
    <article class={`equipment-card tone-boiler state-${tone}`} data-controller-kind="heating">
      <div class="equipment-visual">
        <Icon name="boiler" className="equipment-icon" />
        <div class="boiler-summary">
          <strong class="equipment-state">{caption}</strong>
          {detail}
        </div>
      </div>
      {(module.supplyTemperatureC != null || module.returnTemperatureC != null) && (
        <HeatingTemperatures
          equipment="boiler"
          supply={fresh ? (module.supplyTemperatureC ?? null) : null}
          returnTemperature={fresh ? (module.returnTemperatureC ?? null) : null}
        />
      )}
    </article>
  );
}

interface ControllerSheetProps {
  session: PanelSession;
  snapshot: HubSnapshot;
  device: DeviceView;
  navigation: HubNavigation;
  commands: PanelData['commands'];
  connected: boolean;
  notices: PanelData['notices'];
  onRefresh: PanelData['data']['refresh'];
  onUnlinked: PanelData['data']['acceptUnlinkedDevice'];
  onFirmware: () => void;
  onBackup: () => Promise<string>;
  onClose: () => void;
}

/** Leave the list and its filters mounted behind the selected PLC. */
export function ControllerSheet({
  session,
  snapshot,
  device,
  navigation,
  commands,
  connected,
  notices,
  onRefresh,
  onUnlinked,
  onFirmware,
  onBackup,
  onClose,
}: ControllerSheetProps) {
  const [section, setSection] = useState<PLCSection>();
  const [itemTarget, setItemTarget] = useState<{
    kind: ControllerKind;
    id: string;
    name: string;
    onCameraSaved?: (bindings: CameraSecurityBindings) => void;
  }>();
  const [itemBusy, setItemBusy] = useState(false);
  const configuring = navigation.configuringId === device.id;
  const clearNotice = () => notices.setNotice(null);
  const canEdit =
    device.management?.supported &&
    !device.management.busy &&
    connected &&
    device.online &&
    device.status === 'online' &&
    !commands.sceneStarting &&
    !snapshot.scenes.activeRun;
  function closeItem(saved: boolean) {
    setItemTarget(undefined);
    setItemBusy(false);
    if (saved) void onRefresh();
    else clearNotice();
  }
  function renderItem(
    kind: DeviceModuleKind,
    item: Row,
    card: ComponentChildren,
    headerAction?: ComponentChildren,
    onCameraSaved?: (bindings: CameraSecurityBindings) => void,
  ) {
    const id = text(item.id);
    const name = text(item.name, id);
    const disabled = !canEdit || !id || commands.pending.has(`${device.id}/${kind}`);
    return (
      <div
        class="live-item"
        data-live-kind={kind}
        data-input={text(item.inputId) || undefined}
        key={`${kind}/${id}`}
      >
        <div class="live-item-heading">
          <h3 title={name}>{name}</h3>
          {headerAction}
          {canConfigure && (
            <button
              type="button"
              class="button secondary small"
              data-item-settings={id}
              data-settings-kind={kind}
              aria-haspopup="dialog"
              disabled={disabled}
              aria-label={`Настройки «${name}»`}
              title={disabled ? 'Настройки недоступны' : `Настройки «${name}»`}
              onClick={() => {
                clearNotice();
                if (kind === 'heating') {
                  setSection('heating');
                  navigation.setConfiguringId(device.id);
                } else setItemTarget({ kind, id, name, onCameraSaved });
              }}
            >
              <Icon name="settings" />
            </button>
          )}
        </div>
        {card}
      </div>
    );
  }
  const heating = configuredHeating(device);
  // Keep the operator's selection across refreshes, even if a module temporarily goes stale.
  const filter =
    navigation.filter !== 'all' &&
    (navigation.filter === 'heating' ? heating : device.controllers[navigation.filter])
      ? navigation.filter
      : 'all';

  return (
    <Sheet
      className="controller-sheet"
      title={deviceName(device)}
      subtitle={[
        configuring ? 'Настройки и диагностика' : device.room || session.home.name,
        device.id,
      ]
        .filter(Boolean)
        .join(' · ')}
      icon={configuring ? 'settings' : 'plc'}
      onClose={onClose}
      actions={
        configuring && (
          <button
            type="button"
            class="button secondary small"
            onClick={() => {
              setSection(undefined);
              void onRefresh();
              navigation.setConfiguringId(null);
              clearNotice();
            }}
          >
            <Icon name="back" />К управлению
          </button>
        )
      }
    >
      {configuring ? (
        <PLCEditor
          key={device.id}
          deviceId={device.id}
          supported={device.management?.supported === true}
          onNotice={notices.setNotice}
          onFirmware={onFirmware}
          onBackup={onBackup}
          section={section}
        />
      ) : (
        <div class="controller-controls">
          <DevicePage
            snapshot={snapshot}
            selected={device}
            moduleGrid={filter === 'security' ? SecurityGrid : ModuleGrid}
            renderItem={renderItem}
            heatingTile={
              heating &&
              renderItem(
                'heating',
                { id: 'automation', name: titles.heating },
                <HeatingCard
                  module={heating}
                  fresh={connected && device.online && device.status === 'online' && heating.fresh}
                />,
                <HeatingHistoryButton deviceId={device.id} name={deviceName(device)} iconOnly />,
              )
            }
            navigation={{
              ...navigation,
              filter,
              configureIrrigation(id, rule = '') {
                if (id !== device.id) return;
                setSection(rule ? `irrigation/${encodeURIComponent(rule)}` : 'irrigation');
                navigation.setConfiguringId(id);
                clearNotice();
              },
            }}
            commands={commands}
            brokerConnected={connected}
            clearNotice={clearNotice}
            onNotice={notices.setNotice}
            onUnlinked={onUnlinked}
          />
        </div>
      )}
      {itemTarget ? (
        <Sheet
          className={`controller-sheet item-editor-sheet item-${itemTarget.kind}`}
          icon={moduleIcons[itemTarget.kind]}
          title={itemTarget.name}
          subtitle={`${titles[itemTarget.kind]} · ${deviceName(device)}`}
          busy={itemBusy}
          onClose={() => closeItem(false)}
        >
          <PLCEditor
            deviceId={device.id}
            supported={device.management?.supported === true}
            onNotice={notices.setNotice}
            onFirmware={onFirmware}
            onBackup={onBackup}
            itemTarget={itemTarget}
            onCameraSaved={itemTarget.onCameraSaved}
            onItemBusy={setItemBusy}
            onItemClose={closeItem}
          />
          <ActionNotice notice={notices.notice} onDismiss={clearNotice} />
        </Sheet>
      ) : (
        <ActionNotice notice={notices.notice} onDismiss={clearNotice} />
      )}
    </Sheet>
  );
}
