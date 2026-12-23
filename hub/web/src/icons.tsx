/** @file Единый набор SVG-иконок и изображение платы для интерфейса FCPLCn. */

import type { ComponentChildren } from 'preact';

export type IconName =
  | 'tank'
  | 'irrigation'
  | 'droplet'
  | 'leak'
  | 'tablet'
  | 'home'
  | 'away'
  | 'prepare'
  | 'car'
  | 'camera'
  | 'camera-off'
  | 'folder'
  | 'monitor'
  | 'pencil'
  | 'fullscreen'
  | 'plc'
  | 'activity'
  | 'settings'
  | 'backup'
  | 'restore'
  | 'filter'
  | 'arrow'
  | 'back'
  | 'search'
  | 'logout'
  | 'link'
  | 'light'
  | 'socket'
  | 'weather'
  | 'thermometer'
  | 'thermistor'
  | 'heating'
  | 'boiler'
  | 'electricity'
  | 'cooling'
  | 'shield'
  | 'alarm'
  | 'door'
  | 'window'
  | 'hatch'
  | 'motion'
  | 'check'
  | 'clock'
  | 'wifi'
  | 'refresh'
  | 'room'
  | 'power'
  | 'moon'
  | 'sunrise'
  | 'bed'
  | 'movie'
  | 'music'
  | 'coffee'
  | 'vacuum'
  | 'suitcase'
  | 'party'
  | 'pets'
  | 'telegram'
  | 'person'
  | 'person-add'
  | 'image'
  | 'copy'
  | 'trash'
  | 'chat'
  | 'cloud'
  | 'key';

const droplet =
  'M12 2c-2.8 4.3-7 8.3-7 12.4a7 7 0 0 0 14 0C19 10.3 14.8 6.3 12 2ZM8 15a4 4 0 0 0 4 4';
const drawings: Record<IconName, ComponentChildren> = {
  folder: (
    <path d="M2.5 7V5.5a2 2 0 0 1 2-2H9l2.5 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V7Zm0 2.5h19" />
  ),
  pencil: <path d="M4 16 16.3 3.7a2.8 2.8 0 0 1 4 4L8 20l-5 1 1-5Zm10-10 4 4M4 16l4 4" />,
  backup: (
    <>
      <path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
    </>
  ),
  restore: <path d="M3 4v6h6M3 10a9 9 0 1 1 2 8m7-11v5l3 2" />,
  camera: (
    <>
      <path d="m5 7 12.5-4 2.5 7-12.5 4L5 7Z" />
      <path d="m5.4 8.2-3.4 1.1 1.7 5 3.4-1.1M13 12.3l1.5 4.7H22m0-4v8" />
    </>
  ),
  'camera-off': (
    <>
      <path d="M3 8v9a2 2 0 0 0 2 2h10m3-6V7a2 2 0 0 0-2-2H7m11 5 4-2v8l-3-1.5M3 3l18 18" />
    </>
  ),
  monitor: (
    <>
      <rect x="2.5" y="4" width="19" height="13" rx="2" />
      <path d="M12 17v4m-5 0h10" />
    </>
  ),
  fullscreen: <path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6" />,
  filter: <path d="M3 6h18M6 12h12m-9 6h6" />,
  electricity: (
    <path d="M10 22h4M8 22l3-14m5 14L13 8M4 13l8-5 8 5H4Zm2-6 6-5 6 5H6Zm0 0v3m12-3v3M4 13v3m16-3v3" />
  ),
  boiler: (
    <>
      <rect x="4.5" y="3.5" width="15" height="16" rx="2.5" />
      <path d="M8.5 19.5V22m7-2.5V22m-4.8-8.5c-1.6-2.2 1.6-3.4 1.3-5.8 2.4 2.2 3.2 3.8 2.4 5.3-.6 1.4-2.7 2-3.7.5ZM8 16.8h8" />
    </>
  ),
  droplet: <path d={droplet} />,
  leak: <path d={droplet} stroke="var(--water, #77c5fa)" />,
  irrigation: (
    <>
      <path d="M3 21h18M10 21v-3h4v3M9 18h6" />
      <path
        stroke="var(--spray-color, currentColor)"
        d="M9 13c-1.5-4-4-6-7-5M15 13c1.5-4 4-6 7-5M12 15v-3M12 8V5m0-3v.3M6 6l-2-2m14 2 2-2M3 12l-1 2m19-2 1 2"
      />
    </>
  ),
  tank: (
    <>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 4 16 4 16 0V5M4 13c0 4 16 4 16 0" />
    </>
  ),
  tablet: (
    <>
      <rect x="2" y="4" width="20" height="16" rx="3" />
      <path d="M17 4v16" />
      <circle cx="19.5" cy="12" r=".6" />
      <path d="M6 8h7M6 12h3m-3 4h7m-1-4h1" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="8" r="5" />
      <circle cx="8" cy="8" r="1" />
      <path d="m12 12 9 9m-4-4 3-3m-6 0 3-3" />
    </>
  ),
  image: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <circle cx="8" cy="8" r="1.5" />
      <path d="m3 17 5-5 4 4 4-6 5 7" />
    </>
  ),
  cloud: (
    <>
      <path d="M6 18a5 5 0 1 1 1-10 7 7 0 0 1 13 2 4 4 0 0 1-1 8H6Z" />
      <path d="m9 14 3-3 3 3m-3-3v11" />
    </>
  ),
  telegram: (
    <>
      <path d="m3 10 18-7-5 18-5-7-8-4Z" />
      <path d="m11 14 6-7m-6 7v6l4-4" />
    </>
  ),
  person: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21v-2a8 8 0 0 1 16 0v2" />
    </>
  ),
  'person-add': (
    <>
      <circle cx="9" cy="8" r="4" />
      <path d="M2 21v-2a7 7 0 0 1 12-5m5-3v8m-4-4h8" />
    </>
  ),
  copy: (
    <>
      <rect x="8" y="8" width="12" height="13" rx="2" />
      <path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
    </>
  ),
  trash: (
    <>
      <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
    </>
  ),
  chat: (
    <>
      <path d="M5 3h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-8l-6 4v-4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" />
      <path d="M7 8h10M7 12h7" />
    </>
  ),
  away: (
    <>
      <path d="m3 11 8-7 8 7M5 9v12h8M10 21v-7h4" />
      <path d="M15 17h8m-3-3 3 3-3 3" />
    </>
  ),
  prepare: (
    <>
      <path d="M5 18a7 7 0 0 1 14 0M3 18h18M2 22h20M12 2v3M3 7l2 2m16-2-2 2M1 14h3m16 0h3" />
      <path d="M8 17c-2-2 2-3 0-5m4 5c-2-2 2-3 0-5m4 5c-2-2 2-3 0-5" />
    </>
  ),
  car: (
    <>
      <path d="M4 16H2v-3a2 2 0 0 1 1-1.7L6 10l3-4h7l4 4 2 2v4h-2m-4 0H8M6 10h14" />
      <circle cx="6" cy="16" r="2" />
      <circle cx="18" cy="16" r="2" />
    </>
  ),
  home: (
    <>
      <path d="m3 10 9-7 9 7M5 9v12h14V9M9 21v-7h6v7" />
    </>
  ),
  plc: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <rect x="8" y="8" width="8" height="8" rx="1.5" />
      <path d="M8 1v3m8-3v3M8 20v3m8-3v3M1 8h3m-3 8h3m16-8h3m-3 8h3" />
    </>
  ),
  activity: (
    <>
      <path d="M2 12h4l3-8 5 16 3-8h5" />
    </>
  ),
  settings: (
    <>
      <path d="M5 3v18M12 3v18M19 3v18" />
      <rect x="2.5" y="6" width="5" height="5" rx="1" />
      <rect x="9.5" y="13" width="5" height="5" rx="1" />
      <rect x="16.5" y="5" width="5" height="5" rx="1" />
    </>
  ),
  arrow: (
    <>
      <path d="M4 12h16m-6-6 6 6-6 6" />
    </>
  ),
  back: (
    <>
      <path d="M20 12H4m6-6-6 6 6 6" />
    </>
  ),
  search: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="m15 15 6 6" />
    </>
  ),
  logout: (
    <>
      <path d="M9 4H4v16h5m5-13 5 5-5 5m-6-5h11" />
    </>
  ),
  link: (
    <>
      <rect x="3" y="7" width="7" height="10" rx="2" />
      <rect x="14" y="7" width="7" height="10" rx="2" />
      <path d="M10 12h4M6.5 10v4m11-4v4" />
    </>
  ),
  light: (
    <>
      <path d="M8 16c0-3-3-3.5-3-7a7 7 0 0 1 14 0c0 3.5-3 4-3 7Z" />
      <path d="M9 20h6m-5 3h4M12 0v1M1 5l2 1m18-1-2 1" />
    </>
  ),
  socket: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="6" />
      <path d="M9.5 10.5v3m5-3v3M12 6v2m0 8v2" />
    </>
  ),
  weather: (
    <>
      <circle cx="8" cy="7" r="4" />
      <path d="M8 0v1M1 7H0m2-5L1 1m12 1 1-1M6 17a4 4 0 1 1 1-8 5 5 0 0 1 9 1 3.5 3.5 0 1 1 2 7ZM8 20l-1 2m6-2-1 2m6-2-1 2" />
    </>
  ),
  thermometer: (
    <>
      <path d="M9 14V5a3 3 0 0 1 6 0v9a5 5 0 1 1-6 0Z" />
      <path d="M12 8v10m6-12h3m-3 4h2" />
      <circle cx="12" cy="18" r="1.3" />
    </>
  ),
  thermistor: (
    <>
      <rect x="5" y="9" width="14" height="6" rx=".5" />
      <path d="M2 12h3m14 0h3M3 19h4L17 5" />
    </>
  ),
  heating: (
    <>
      <rect x="3" y="9" width="18" height="11" rx="2" />
      <path d="M7 11v7m5-7v7m5-7v7M7 20v2m10-2v2M7 6c-3-2 3-3 0-5m5 5c-3-2 3-3 0-5m5 5c-3-2 3-3 0-5" />
    </>
  ),
  cooling: (
    <>
      <path d="M12 2v20M3.5 7l17 10M3.5 17l17-10M9 4l3 3 3-3M9 20l3-3 3 3M4 10l4-1-1-4m13 9-4 1 1 4M4 14l4 1-1 4m13-9-4-1 1-4" />
    </>
  ),
  shield: (
    <>
      <path d="m12 2 8 3v6c0 6-8 11-8 11S4 17 4 11V5Z" />
      <path d="m8 12 3 3 5-6" />
    </>
  ),
  alarm: (
    <>
      <path d="m12 2 8 3v6c0 6-8 11-8 11S4 17 4 11V5Z" />
      <path d="M12 7v6" />
      <circle cx="12" cy="17" r=".6" class="filled" />
    </>
  ),
  door: (
    <>
      <path d="M5 22V2h14v20M8 22V5h8v17M14 13h.2M3 22h18" />
    </>
  ),
  window: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M12 3v18M3 12h18" />
    </>
  ),
  hatch: <path d="M3 16h18v5H3zM3 16l13-10 5 10M13 8l-1.5-2" />,
  motion: (
    <>
      <circle cx="14" cy="4" r="2" />
      <path d="m10 8 5 2 4 4M10 8l-4 5m6-4-2 7-4 6m4-6 6 6M3 5a10 10 0 0 0 0 14" />
    </>
  ),
  check: <path d="m5 12 4 4L19 6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 6v6l4 2" />
    </>
  ),
  wifi: (
    <>
      <path d="M2 8a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0m-10 4a5 5 0 0 1 6 0" />
      <circle cx="12" cy="20" r=".7" class="filled" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 8a8.5 8.5 0 0 0-15-2L2 9m0-6v6h6M4 16a8.5 8.5 0 0 0 15 2l3-3m0 6v-6h-6" />
    </>
  ),
  room: (
    <>
      <rect x="3" y="4" width="18" height="17" rx="2" />
      <path d="M3 11h8V4m0 7v10m0-6h10" />
    </>
  ),
  power: (
    <>
      <path d="M12 2v9m-5-7a9 9 0 1 0 10 0" />
    </>
  ),
  moon: <path d="M20.2 15.2A8.7 8.7 0 0 1 8.8 3.8 8.8 8.8 0 1 0 20.2 15.2ZM17.5 3.5v5M15 6h5" />,
  sunrise: <path d="M6.5 16a5.5 5.5 0 0 1 11 0M3 16h18M6 20h12M12 3.5v3m-7.5 1 2 2m13-2-2 2" />,
  bed: <path d="M3 19V7m0 9h18v3M3 12h16a2 2 0 0 1 2 2v2M6.5 12V9.5h4V12" />,
  movie: (
    <>
      <rect x="3" y="6" width="18" height="14" rx="2" />
      <path d="M3 10h18M8 6l-2 4m8-4-2 4m8-4-2 4m-8 2.5 4.5 2.5-4.5 2.5Z" />
    </>
  ),
  music: (
    <>
      <path d="M9 17V6l10-3v11M9 9l10-3" />
      <ellipse cx="6.5" cy="17" rx="2.5" ry="2" />
      <ellipse cx="16.5" cy="14" rx="2.5" ry="2" />
    </>
  ),
  coffee: (
    <path d="M4 8h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5Zm13 1h2a2 2 0 0 1 0 4h-2M3 21h16M8 3v2m4-2v2" />
  ),
  vacuum: (
    <>
      <circle cx="12" cy="11.5" r="8" />
      <circle cx="12" cy="9" r="1.7" />
      <path d="M7 14.5h10M7.5 18l-2 2.5m11-2.5 2 2.5" />
    </>
  ),
  suitcase: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M8 7v13m8-13v13" />
    </>
  ),
  party: (
    <path d="m4 20 3.5-11 7.5 7.5L4 20Zm2-6 4 4m2-11c0-2 1.5-3 3-3m2 8c0-2 1.5-3 3-3m-1-6v4m-2-2h4M10 4l.2.2m9 10 .2.2" />
  ),
  pets: (
    <>
      <ellipse cx="5.1" cy="9.8" rx="1.6" ry="2.2" transform="rotate(-20 5.1 9.8)" />
      <ellipse cx="9.4" cy="6.5" rx="1.6" ry="2.3" />
      <ellipse cx="14.6" cy="6.5" rx="1.6" ry="2.3" />
      <ellipse cx="18.9" cy="9.8" rx="1.6" ry="2.2" transform="rotate(20 18.9 9.8)" />
      <path d="M12 11.6c-2.2 0-5.8 3.8-5.8 6 0 1.5 1 2.4 2.4 2.4 1.2 0 2.1-.7 3.4-.7s2.2.7 3.4.7c1.4 0 2.4-.9 2.4-2.4 0-2.2-3.6-6-5.8-6Z" />
    </>
  ),
};

/** Рисует именованную иконку из общего набора с необязательным дополнительным классом. */
export function Icon({ name, className = '' }: { name: IconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      class={`icon ${className}`}
      data-icon={name}
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {drawings[name]}
    </svg>
  );
}

/** Рисует стандартную плату PLC для карточек без выбранной тематической иллюстрации. */
export function BoardArt() {
  return (
    <svg class="board-art" viewBox="0 0 280 160" fill="none" aria-hidden="true" focusable="false">
      <path
        class="board-wire"
        d="M20 100h20m200 0h20M65 18v12m30-12v12m30-12v12m30-12v12m30-12v12m30-12v12M65 130v12m30-12v12m30-12v12m30-12v12m30-12v12m30-12v12"
      />
      <rect class="board-shell" x="37" y="32" width="206" height="96" rx="12" />
      <path class="board-lines" d="M53 48h174M53 112h174M53 53v54m174-54v54" />
      <rect class="board-chip" x="113" y="57" width="54" height="45" rx="7" />
      <path
        class="board-chip-lines"
        d="M126 65h28v29h-28Zm-8-11v-5m10 5v-5m11 5v-5m11 5v-5m11 5v-5m-43 56v5m10-5v5m11-5v5m11-5v5m11-5v5m-51-51h-5m5 11h-5m5 11h-5m68-22h5m-5 11h5m-5 11h5"
      />
      <g class="board-terminals">
        <rect x="54" y="26" width="23" height="15" rx="3" />
        <rect x="84" y="26" width="23" height="15" rx="3" />
        <rect x="114" y="26" width="23" height="15" rx="3" />
        <rect x="144" y="26" width="23" height="15" rx="3" />
        <rect x="174" y="26" width="23" height="15" rx="3" />
        <rect x="204" y="26" width="23" height="15" rx="3" />
        <rect x="54" y="119" width="23" height="15" rx="3" />
        <rect x="84" y="119" width="23" height="15" rx="3" />
        <rect x="114" y="119" width="23" height="15" rx="3" />
        <rect x="144" y="119" width="23" height="15" rx="3" />
        <rect x="174" y="119" width="23" height="15" rx="3" />
        <rect x="204" y="119" width="23" height="15" rx="3" />
      </g>
      <path
        class="board-traces"
        d="M72 63h23v14h15m-38 18h16V84h22m60-21h19v13h16m-35 13h21v10h14"
      />
      <circle class="board-led" cx="70" cy="80" r="3" />
      <circle class="board-led-secondary" cx="207" cy="60" r="3" />
      <path class="board-text" d="M191 87h18m-18 5h13m-13 5h16" />
    </svg>
  );
}
