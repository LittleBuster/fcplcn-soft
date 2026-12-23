// Все рисунки поставляются с приложением. Данные из облака не используются как SVG.
const paths = {
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  objects: 'M2 12 9 6l7 6M4 11v9h10v-9M8 20v-6h3v6M12 6l4-3 6 5M19 7v11h-2',
  pencil: 'm14 5 5 5M3 21l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L4 16z',
  dashboard:
    'M3 4a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v6H3z M14 3h6a1 1 0 0 1 1 1v11h-7z M3 14h7v7H4a1 1 0 0 1-1-1z M14 19h7v1a1 1 0 0 1-1 1h-6z',
  home: 'M2 10.5 12 2l10 8.5 M4.5 9v12H10v-7h4v7h5.5V9',
  away: 'M11 21H4V9M2 10l10-8 9 7M12 15h10m-4-4 4 4-4 4',
  moon: 'M20.7 14.4A9.1 9.1 0 0 1 9.6 3.3 9 9 0 1 0 20.7 14.4Z M16.5 3v5M14 5.5h5m2 3.5v2m-1-1h2',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42m-14.14 0 1.42-1.42m11.3-11.3 1.42-1.42',
  car: 'M3 11l3-6h12l3 6M3 11h18l1 2v5H2v-5zM4 19v1h2v-1m12 0v1h2v-1M5 14h2m10 0h2',
  scenes: 'M12 2 2 7.5 12 13l10-5.5zM2 12l10 5.5L22 12M2 16.5 12 22l10-5.5',
  cameras: 'm5 7 12.5-4 2.5 7-12.5 4L5 7ZM5.4 8.2-3.4 1.1 1.7 5 3.4-1.1M13 12.3l1.5 4.7H22m0-4v8',
  events: 'M4 6a9 9 0 1 1-1 10M4 2v5h5M12 7v5l3 2',
  controllers:
    'M5 5h14v14H5zM9 9h6v6H9zM8 2v3m4-3v3m4-3v3M8 19v3m4-3v3m4-3v3M2 8h3m-3 4h3m-3 4h3M19 8h3m-3 4h3m-3 4h3',
  admin:
    'M12 2 4 5v6c0 5 3.2 8.5 8 11 4.8-2.5 8-6 8-11V5zM12 13a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5Zm0 0v3',
  users:
    'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20v-1a5 5 0 0 1 5-4h6a5 5 0 0 1 5 4v1M17 4a4 4 0 0 1 0 8m2 3q3 1 3 5',
  user: 'M16 7.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-1a6 6 0 0 1 6-5h4a6 6 0 0 1 6 5v1',
  bell: 'M5 10a7 7 0 0 1 14 0c0 3 .3 4.5 2 6v1H3v-1c1.7-1.5 2-3 2-6M10 20q2 2.8 4 0',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  left: 'm15 6-6 6 6 6',
  move: 'M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  close: 'M6 6l12 12M18 6 6 18',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
  play: 'M7 4.5a1 1 0 0 1 1.5-.85l12 7.5a1 1 0 0 1 0 1.7l-12 7.5A1 1 0 0 1 7 19.5Z',
  refresh: 'M21 10a9 9 0 0 0-15-5L3 8M3 3v5h5m-5 6a9 9 0 0 0 15 5l3-3m0 5v-5h-5',
  shield: 'M12 2 3.8 5v6.2C3.8 17.3 12 22 12 22s8.2-4.7 8.2-10.8V5ZM8.5 11.8l2.4 2.5 4.7-5',
  check: 'm4 12 5 5L20 6',
  cloud: 'M6 19a5 5 0 1 1 .2-10A7 7 0 0 1 20 11a4.2 4.2 0 0 1-1.5 8z',
  wifi: 'M2 8a15 15 0 0 1 20 0M5.5 12a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0M12 20h.01',
  eye: 'M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hide: 'M3 3l18 18M10 5q7-1 12 7l-2.8 3.4M6.5 6.5Q4 8 2 12q6 9 14 6M9 10q-1 5 4 5',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  logout: 'M10 4H4v16h6M9 12h13m-5-5 5 5-5 5',
  room: 'M4 21h16M6 21V3h12v18M14 12h.2',
  thermo:
    'M9 13.2V5a3 3 0 1 1 6 0v8.2a5 5 0 1 1-6 0ZM12 10v7m1 0a1 1 0 1 1-2 0 1 1 0 1 1 2 0M18 5h2m-2 4h1',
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
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l4 2',
  settings:
    'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  alert: 'M12 3 2 20h20ZM12 9v4m0 3h.01',
};
export function icon(name, size = 20) {
  const path = Object.hasOwn(paths, name) ? paths[name] : paths.home;
  const water =
    name === 'tanks'
      ? '<path fill="#77c5fa" fill-opacity=".72" stroke="none" d="M5 13q3-2 7 0t7 0v5a7 3 0 0 1-14 0z"/>'
      : '';
  const drop = name === 'drop' || name === 'leaks' ? ' water-drop' : '';
  return `<svg class="icon${drop}" width="${size}" height="${size}" aria-hidden="true" viewBox="0 0 24 24">${water}<path d="${path}"/></svg>`;
}
