/**
 * @file icons.mts
 * @brief Shared Home icon markup.
 */
import { homeIcons } from './tiles.js';

// Все рисунки поставляются с приложением. Данные из облака не используются как SVG.
const paths: Record<string, string> = {
  ...homeIcons,
  away: 'M11 21H4V9M2 10l10-8 9 7M12 15h10m-4-4 4 4-4 4',
  moon: 'M20.7 14.4A9.1 9.1 0 0 1 9.6 3.3 9 9 0 1 0 20.7 14.4Z M16.5 3v5M14 5.5h5m2 3.5v2m-1-1h2',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42m-14.14 0 1.42-1.42m11.3-11.3 1.42-1.42',
  car: 'M3 11l3-6h12l3 6M3 11h18l1 2v5H2v-5zM4 19v1h2v-1m12 0v1h2v-1M5 14h2m10 0h2',
  admin:
    'M12 2 4 5v6c0 5 3.2 8.5 8 11 4.8-2.5 8-6 8-11V5zM12 13a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5Zm0 0v3',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  left: 'm15 6-6 6 6 6',
  move: 'M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4',
  close: 'M6 6l12 12M18 6 6 18',
  minus: 'M5 12h14',
  play: 'M7 4.5a1 1 0 0 1 1.5-.85l12 7.5a1 1 0 0 1 0 1.7l-12 7.5A1 1 0 0 1 7 19.5Z',
  eye: 'M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hide: 'M3 3l18 18M10 5q7-1 12 7l-2.8 3.4M6.5 6.5Q4 8 2 12q6 9 14 6M9 10q-1 5 4 5',
  room: 'M4 21h16M6 21V3h12v18M14 12h.2',
  drop: 'M12 2Q5 11 5 14a7 7 0 0 0 14 0Q19 11 12 2ZM8.5 14q0 3 3 3.5',
  meteo:
    'M6 20a4 4 0 0 1 .3-8A6 6 0 0 1 18 13a3.5 3.5 0 0 1 .3 7ZM10 7a4 4 0 0 1 7.4 2.2M14 1v1m6 1-1 1m3 4h-1M8 3l1 1',
  lights: 'M9 16c0-3.5-4-4.4-4-8a7 7 0 0 1 14 0c0 3.6-4 4.5-4 8ZM9 19h6m-5 3h4M10 9l2 2 2-2m-2 2v5',
  lamp: 'M7 4h10l4 10H3zM12 14v7M8 21h8m1-7v4',
  sockets:
    'M3 7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4zM9 9v3m6-3v3m-6 4q3 3 6 0',
  thermostats: 'M4 4v13a2 2 0 0 0 4 0V7a2 2 0 0 1 4 0v10a2 2 0 0 0 4 0V7a2 2 0 0 1 4 0v13M2 22h20',
  heating: 'M5 3h14v16H5zM8 19v3m8-3v3M12 7c1 3 3 4 3 6a3 3 0 0 1-6 0q0-2 3-6Z',
  tanks: 'M5 6a7 3 0 1 1 14 0v12a7 3 0 0 1-14 0zM5 6a7 3 0 0 0 14 0M5 13q3-2 7 0t7 0',
  leaks: 'M4 19q2-2 4 0t4 0 4 0 4 0M12 2q-4.6 6.4-4.6 9a4.6 4.6 0 0 0 9.2 0q0-2.6-4.6-9Z',
  power: 'M13.5 2 4 14h7l-1 8L20 10h-7.5z',
  irrigation:
    'M4 21h16M9 21v-4h6v4M12 13Q10 1 3 9m9 4q2-12 9-4M2 13l-.5 1M22 13l.5 1M6 11l-.5 1m13-1 .5 1M12 2v2',
  graph: 'M3 3v17h18M6 14l4-4 4 2 6-7',
  settings:
    'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  alert: 'M12 3 2 20h20ZM12 9v4m0 3h.01',
};
/** @brief Return SVG markup for a named Home symbol. */
export function icon(name: string, size = 20) {
  const path = Object.hasOwn(paths, name) ? paths[name] : paths.home;
  const water =
    name === 'tanks'
      ? '<path fill="var(--water)" fill-opacity=".72" stroke="none" d="M5 13q3-2 7 0t7 0v5a7 3 0 0 1-14 0z"/>'
      : '';
  const drop = name === 'drop' || name === 'leaks' ? ' water-drop' : '';
  return `<svg class="icon${drop}" width="${size}" height="${size}" aria-hidden="true" viewBox="0 0 24 24">${water}<path d="${path}"/></svg>`;
}
