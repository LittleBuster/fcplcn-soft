/**
 * @file tiles.d.ts
 * @brief Public interface of the Preact dashboard bundle.
 */
import type { Channel, Scene, Notify } from '../model.js';
import type { HistoryReader } from '../tiles/bridge.js';
import type { ThermostatState } from '../../hub/web/src/thermostat.js';
export { TilePages } from '../../hub/web/src/features/pult/pages.mts';
export { moveTile, orderedTiles } from '../../hub/web/src/features/pult/layout.mts';
export const homeIcons: Record<string, string>;
export const sceneIds: string[];
/** @brief Map the scenario appearance to a Home icon and color. */
export function sceneArtwork(scene: Scene): { color: string; svg: string; icon: string };
/** @brief Return the state, caption and trusted SVG for a temperature zone. */
export function thermostatDisplay(channel: Channel): {
  state: ThermostatState;
  caption: string;
  svg: string;
};
/** @brief Validate a selected profile image. */
export function readAvatar(data: unknown): string | null;
/** @brief Attach the image editor to the user profile form. */
export function mountAvatarEditor(
  container: HTMLElement,
  name: string,
  image: string | null,
  save: (photo: string | null) => Promise<unknown>,
): () => void;
/** @brief Release mounted dashboard tile components. */
export function unmountTiles(container: Element | null): void;
/** @brief Render the visible channels with the supplied dashboard actions. */
export function mountTiles(
  container: HTMLElement,
  devices: Channel[],
  options: {
    connected: boolean;
    readOnly: boolean;
    pendingId?: string;
    toggle: (channel: Channel) => void;
    inspect: (channel: Channel) => void;
    history: HistoryReader;
    notify?: Notify;
  },
): void;
