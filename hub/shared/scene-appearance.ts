/**
 * @file scene-appearance.ts
 * @brief Allowlisted colors and icons for scene cards shared by the LAN and cloud interfaces.
 */
import { isRecord } from './controller-items.js';

export const sceneColors = [
  'blue',
  'green',
  'amber',
  'violet',
  'rose',
  'cyan',
  'slate',
  'red',
] as const;
export type SceneColor = (typeof sceneColors)[number];

export const sceneIcons = [
  'activity',
  'home',
  'away',
  'car',
  'shield',
  'light',
  'socket',
  'heating',
  'droplet',
  'irrigation',
  'clock',
  'moon',
  'sunrise',
  'bed',
  'movie',
  'music',
  'coffee',
  'vacuum',
  'suitcase',
  'party',
  'pets',
] as const;
export type SceneIcon = (typeof sceneIcons)[number];

export interface SceneAppearance {
  color?: SceneColor;
  icon?: SceneIcon;
}

/** @brief Recognize a supported scene accent. */
export const isSceneColor = (value: unknown): value is SceneColor =>
  sceneColors.includes(value as SceneColor);
/** @brief Recognize an icon in the scene palette. */
export const isSceneIcon = (value: unknown): value is SceneIcon =>
  sceneIcons.includes(value as SceneIcon);

/** Copy only known presentation values from a hub snapshot or saved cloud observation. */
export function projectSceneAppearance(value: unknown): SceneAppearance | undefined {
  if (!isRecord(value)) return;
  const { color, icon } = value;
  if (!isSceneColor(color) && !isSceneIcon(icon)) return;
  return {
    ...(isSceneColor(color) && { color }),
    ...(isSceneIcon(icon) && { icon }),
  };
}
