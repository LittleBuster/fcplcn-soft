/**
 * @file tank-diagram.tsx
 * @brief Схема бака с уровнем воды и отдельными отметками датчиков.
 */
import './tank-diagram.css';

/** @brief Draw a cylindrical vessel; missing measurements never become an empty/full reading. */
export function TankDiagram({
  id,
  level,
  levels,
  compact = false,
}: {
  id: string;
  level: number | null;
  levels: (boolean | null)[];
  compact?: boolean;
}) {
  const known = level !== null && level >= 0 && level <= 100;
  const surface = 145 - (known ? (115 * level) / 100 : 0);
  return (
    <svg
      class="tank-cylinder"
      viewBox={compact ? '32 4 168 168' : '20 0 180 176'}
      role="img"
      aria-label={known ? `Уровень воды ${level} %` : 'Нет достоверных данных об уровне воды'}
      data-tank-level={known ? level : 'unknown'}
    >
      <defs>
        <linearGradient id={`${id}-shell`} x1="0" x2="1">
          <stop stop-color="#213b34" />
          <stop offset=".45" stop-color="#2b5044" />
          <stop offset="1" stop-color="#172f29" />
        </linearGradient>
        <linearGradient id={`${id}-water`} x1="0" y1="0" x2="0" y2="1">
          <stop stop-color="#80e1ff" />
          <stop offset="1" stop-color="#238ac6" />
        </linearGradient>
        <clipPath id={`${id}-clip`}>
          <path d="M45 30c0-22 130-22 130 0v115c0 22-130 22-130 0Z" />
        </clipPath>
      </defs>
      <path d="M45 30c0-22 130-22 130 0v115c0 22-130 22-130 0Z" fill={`url(#${id}-shell)`} />
      {known && level > 0 ? (
        <g clip-path={`url(#${id}-clip)`} data-tank-water>
          <rect x="45" y={surface} width="130" height={162 - surface} fill={`url(#${id}-water)`} />
          <ellipse cx="110" cy={surface} rx="65" ry="15" fill="#8ae5ff" opacity=".8" />
          <path
            d={`M55 ${surface + 5}q28-8 55 0t55 0`}
            fill="none"
            stroke="#d5f6ff"
            opacity=".6"
            stroke-width="2"
          />
        </g>
      ) : null}
      <path
        d="M45 30c0-22 130-22 130 0v115c0 22-130 22-130 0Z"
        fill="none"
        stroke={known ? 'var(--accent)' : 'var(--subtle, var(--muted))'}
        stroke-width={compact ? 4 : 2.5}
      />
      <ellipse
        cx="110"
        cy="30"
        rx="65"
        ry="16"
        fill="none"
        stroke="var(--accent)"
        stroke-width={compact ? 3 : 2}
      />
      <path d="M57 45v86" stroke="#d2ecf5" stroke-width="5" opacity=".12" stroke-linecap="round" />
      {!compact ? (
        <text x="110" y="110" text-anchor="middle" class="tank-level-number">
          {known ? `${level} %` : '—'}
        </text>
      ) : null}
      {levels.map((wet, index) => (
        <g
          key={index}
          data-tank-sensor={index}
          data-state={wet === null ? 'unknown' : wet ? 'wet' : 'dry'}
          transform={`translate(${compact ? 190 : 187} ${levels.length === 1 ? 132 : 132 - (100 * index) / (levels.length - 1)})`}
        >
          <path
            d={compact ? 'M-13 0H0' : 'M-10 0H0'}
            stroke="var(--accent-outline, var(--accent-line))"
            stroke-width={compact ? 3 : 2}
          />
          <circle
            r={compact ? 7 : 5}
            fill={wet === true ? 'var(--accent)' : 'var(--accent-soft, var(--panel))'}
            stroke={wet === null ? 'var(--muted)' : 'var(--accent)'}
            stroke-width={compact ? 3 : 1.5}
          />
        </g>
      ))}
    </svg>
  );
}
