/**
 * @file index.tsx
 * @brief Preact dashboard and avatar editor mount points.
 */
/** Mount the same channel components used by the hub inside the desktop dashboard. */
import { render } from 'preact';
import { AvatarEditor } from '../../cloud/web/src/components/avatar-editor';
import { projectSceneAppearance, type SceneIcon } from '../../hub/shared/scene-appearance';
import { Icon } from '../../hub/web/src/icons';
import { thermostatCaptions, thermostatState } from '../../hub/web/src/thermostat';
import type { Channel as HomeChannel } from '../model';
import { resolveSceneAppearance } from '../../hub/web/src/features/scenes/appearance';
import { SecurityTile } from '../../hub/web/src/features/pult/security-tile';
import { PultControlTile } from '../../hub/web/src/features/pult/control-tile';
import { PultMonitoringTile } from '../../hub/web/src/features/pult/monitoring-tile';
import type { PultEntry, PultMonitoringEntry } from '../../hub/web/src/features/pult/model';
import { bindHistory, type HistoryReader } from './bridge';
import { confirmAction, styleValidation } from './confirmation';
import '../../hub/web/src/styles/pult.css';
import '../../hub/web/src/styles/tile-pager.css';
import '../../hub/web/src/features/scenes/styles/palette.css';
export { homeIcons } from '../../hub/web/src/home-icons';
export { readAvatar } from '../../cloud/shared/avatar';
export { TilePages } from '../../hub/web/src/features/pult/pages.mts';
export { moveTile, orderedTiles } from '../../hub/web/src/features/pult/layout.mts';
export { sceneIds } from '../../hub/shared/types';

window.fcplcnConfirm = confirmAction;
/** @brief Present field errors in the application theme. */
styleValidation(document);

/** @brief Attach the image editor to the user profile form. */
export function mountAvatarEditor(
  container: HTMLElement,
  name: string,
  avatar: string | null,
  save: (value: string | null) => Promise<void>,
) {
  const update = (value: string | null) =>
    render(<AvatarEditor name={name} avatar={value} onSave={onSave} />, container);
  async function onSave(value: string | null) {
    await save(value);
    if (container.isConnected) update(value);
  }
  update(avatar);
  return () => render(null, container);
}

// Only locally bundled hub drawings can enter Home's HTML templates.
const sceneDrawings = new Map<SceneIcon, string>();
/** @brief Map the scenario appearance to a Home icon and color. */
export function sceneArtwork(scene: {
  id: string;
  appearance?: unknown;
  schedule?: { enabled: boolean };
}) {
  const { color, icon } = resolveSceneAppearance({
    id: scene.id,
    appearance: projectSceneAppearance(scene.appearance),
    schedule: scene.schedule,
  });
  let svg = sceneDrawings.get(icon);
  if (!svg) {
    const holder = document.createElement('span');
    render(<Icon name={icon} />, holder);
    svg = holder.innerHTML;
    sceneDrawings.set(icon, svg);
  }
  return { color, icon, svg };
}

const thermostatDrawings = new Map<string, string>();
/** @brief Keep the zone list and channel details in sync with the dashboard's relay indication. */
export function thermostatDisplay(channel: HomeChannel) {
  const { item, module } = channel.tile ?? {};
  const state = thermostatState(
    item ?? {},
    channel.online && module?.fresh === true,
    module?.data?.enabled === true,
  );
  const name =
    channel.mode === 'cooling'
      ? 'cooling'
      : /(?:^|\s)пол(?:$|\s)|floor/iu.test(channel.name)
        ? 'underfloor'
        : 'heating';
  const key = name + '/' + state;
  let svg = thermostatDrawings.get(key);
  if (!svg) {
    const holder = document.createElement('span');
    render(<Icon name={name} thermostat={state} />, holder);
    svg = holder.innerHTML;
    thermostatDrawings.set(key, svg);
  }
  return { state, svg, caption: thermostatCaptions[state] };
}

type Channel = {
  id: string;
  name: string;
  online: boolean;
  value: boolean | null;
  phase?: string | null;
  deviceName: string;
  writable: boolean;
  tile: PultEntry | PultMonitoringEntry | { kind: 'security' };
};
type Dashboard = {
  connected: boolean;
  readOnly: boolean;
  pendingId?: string;
  inspect: (device: Channel) => void;
  toggle: (device: Channel) => void;
  history: HistoryReader;
};

/** @brief Render the visible channels with the supplied dashboard actions. */
export function mountTiles(container: HTMLElement, channels: Channel[], actions: Dashboard) {
  const paths = new Map<string, string>();
  const cards = channels.map((channel) => {
    const entry = channel.tile;
    const openDevice = () => actions.inspect(channel);
    if (entry.kind === 'security')
      return <SecurityTile key={channel.id} channel={channel} open={openDevice} />;
    const path = '/devices/' + encodeURIComponent(entry.device.id) + '/' + entry.kind;
    const blocked = actions.readOnly || !channel.online || !channel.writable || !actions.connected;
    if (entry.kind === 'heating') paths.set(path + '/history', channel.id);
    if (entry.kind === 'heating' || entry.kind === 'power')
      return (
        <PultMonitoringTile
          key={entry.key}
          entry={entry}
          connected={actions.connected}
          openDevice={openDevice}
          heatingControl={
            entry.kind === 'heating'
              ? {
                  disabled: blocked,
                  pending: channel.id === actions.pendingId,
                  toggle: () => actions.toggle(channel),
                }
              : undefined
          }
        />
      );
    if (entry.kind === 'meteo' || entry.kind === 'thermostats')
      paths.set(path + '/' + encodeURIComponent(String(entry.item.id)) + '/history', channel.id);
    return (
      <PultControlTile
        key={entry.key}
        entry={entry}
        pending={channel.id === actions.pendingId}
        connected={actions.connected}
        controlsBlocked={blocked}
        openDevice={openDevice}
        onCommand={async (controller, kind, id, value) => {
          if (
            !blocked &&
            controller === entry.device.id &&
            kind === entry.kind &&
            id === entry.item.id &&
            typeof channel.value === 'boolean' &&
            value === !channel.value
          )
            actions.toggle(channel);
        }}
      />
    );
  });
  bindHistory(paths, actions.history);
  render(<>{cards}</>, container);
}

/** @brief Release mounted dashboard tile components. */
export function unmountTiles(container: HTMLElement | null) {
  if (!container) return;
  bindHistory(new Map());
  render(null, container);
}
