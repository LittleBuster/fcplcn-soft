/** @file Виды плат PLC для карточек устройств. */
import { BoardArt } from './icons';

const kinconyB8BoardId = 'kincony-b8';
const kinconyB16BoardId = 'kincony-b16';

export function isKinconyBoard(
  boardId?: string | null,
): boardId is typeof kinconyB8BoardId | typeof kinconyB16BoardId {
  return boardId === kinconyB8BoardId || boardId === kinconyB16BoardId;
}

export function plcBoardLabel(boardId?: string | null) {
  if (boardId === 'waveshare-lcd-4') return 'WAVESHARE-LCD-4';
  return isKinconyBoard(boardId) ? boardId.toUpperCase() : boardId;
}

function TerminalBlock({
  x,
  y,
  width,
  pins,
  blue = false,
}: {
  x: number;
  y: number;
  width: number;
  pins: number;
  blue?: boolean;
}) {
  const pitch = width / pins;
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect
        width={width}
        height="13"
        rx="2"
        fill={blue ? '#294c78' : '#315d55'}
        stroke={blue ? '#8eb4e3' : '#81b7a5'}
      />
      <path d={`M2 11h${width - 4}`} stroke={blue ? '#203a5a' : '#23483f'} />
      {Array.from({ length: pins }, (_, pin) => (
        <circle
          key={pin}
          cx={(pin + 0.5) * pitch}
          cy="5.9"
          r={Math.min(2.25, pitch * 0.28)}
          fill={blue ? '#abc6e2' : '#adc9bd'}
          stroke="none"
        />
      ))}
    </g>
  );
}

function Chip({ x, y, width }: { x: number; y: number; width: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <path
        d={`M4-2v19m${(width - 8) / 3}-19v19m${(width - 8) / 3}-19v19m${(width - 8) / 3}-19v19`}
        stroke="#7592a5"
      />
      <rect width={width} height="15" rx="2" fill="#142234" stroke="#59748d" />
      <circle cx="3.6" cy="4" r="1" fill="#7592a5" stroke="none" />
    </g>
  );
}

function CurrentBoard() {
  return (
    <>
      <rect x="23" y="19" width="234" height="145" rx="6" fill="#142b36" stroke="#588891" />
      <path d="M27 158h226v5H27Z" fill="#17313e" stroke="none" />
      <path d="M35 33h210M30 85h220M34 146h215" stroke="#375c67" />
      {Array.from({ length: 16 }, (_, channel) => {
        const x = 30 + channel * 13.8;
        return (
          <g key={channel}>
            <TerminalBlock x={x} y={19} width={12} pins={2} />
            <rect
              class="plc-board-relay"
              x={x + 0.5}
              y="38"
              width="11"
              height="42"
              rx="2"
              fill="#839eae"
              stroke="#bacbd6"
            />
            <path d={`M${x + 3} 41v33`} stroke="#c4d5df" opacity=".56" />
            <path d={`M${x + 3} 78h6`} stroke="#54748b" />
          </g>
        );
      })}
      <rect x="33" y="86" width="199" height="61" rx="4" fill="#1a3442" stroke="#60899d" />
      <path
        d="M43 106h25l9-9h31m51-1h34l9-5h19m-9 20h-22l-9 9h-23m37 15h-29l-11-7m-51-26H91l-8 9H71m34 15H94l-9 9H72m80 5v-7m60-7h11v12M86 116h13"
        stroke="#507b81"
      />
      <path d="M38 92h35m12 47h19m91-38h22" stroke="#657e73" />
      <circle cx="44" cy="92" r="2" fill="#91d7ae" />
      <circle cx="52" cy="92" r="2" fill="#82bceb" />
      <circle cx="60" cy="92" r="2" fill="#e2c17d" />
      <rect x="110" y="94" width="45" height="37" rx="3" fill="#2d524d" stroke="#89aa9b" />
      <path
        d="M114 132v2m6-2v2m6-2v2m6-2v2m6-2v2m6-2v2m6-2v2M109 101h-3m3 7h-3m3 7h-3m3 7h-3m50-21h3m-3 7h3m-3 7h3m-3 7h3"
        stroke="#bbab7f"
      />
      <path d="M115 98h27v7h9v21h-36Z" fill="#9db6c9" stroke="#cee0ec" />
      <path d="M118 101h21m-21 3v16" stroke="#d6e5ee" opacity=".72" />
      <circle cx="147" cy="100" r="3" fill="#5a777d" stroke="#d2bd8b" />
      <Chip x={76} y={100} width={21} />
      <Chip x={169} y={101} width={23} />
      <Chip x={171} y={125} width={24} />
      <rect x="201" y="104" width="19" height="25" rx="2" fill="#26394e" stroke="#7c94a9" />
      <path d="M204 108h13m-13 4h9m-9 12h13" stroke="#5d788f" />
      <circle cx="243" cy="94" r="8" fill="#57768e" stroke="#b1c6d9" />
      <path d="M239 94h8m-4-4v8" stroke="#c9d9e4" />
      <TerminalBlock x={31} y={147} width={47} pins={5} />
      <TerminalBlock x={82} y={147} width={58} pins={7} />
      <TerminalBlock x={144} y={147} width={40} pins={5} />
      <TerminalBlock x={188} y={147} width={39} pins={5} />
      <TerminalBlock x={231} y={147} width={19} pins={2} />
      <rect x="39" y="111" width="39" height="43" rx="4" fill="#536f85" stroke="#a2bbce" />
      <rect x="43" y="112" width="31" height="29" rx="2" fill="#8faabe" stroke="#c3d7e6" />
      <path d="M46 142h25v8H46v-8Z" fill="#172838" stroke="#6f8ea5" />
      <path d="M51 146h15m-19-29v13m23-13v13" stroke="#cadbe8" />
      <circle cx="73" cy="150" r="1.3" fill="#9cdec0" stroke="none" />
      <rect x="84" y="124" width="19" height="8" rx="3" fill="#101d2c" stroke="#a9c3d9" />
    </>
  );
}

function LegacyBoard() {
  return (
    <>
      <rect x="23" y="19" width="234" height="145" rx="6" fill="#161f2d" stroke="#6e849f" />
      <path d="M29 159h222v4H29Z" fill="#222f42" stroke="none" />
      <TerminalBlock x={31} y={19} width={19} pins={2} blue />
      {Array.from({ length: 8 }, (_, channel) => {
        const x = 54 + channel * 24.75;
        return (
          <g key={channel}>
            <TerminalBlock x={x} y={19} width={23} pins={2} blue />
            <rect
              class="plc-board-relay"
              x={x}
              y="37"
              width="23"
              height="45"
              rx="3"
              fill="#1b293c"
              stroke="#72859f"
            />
            <path d={`M${x + 3} 40h17l-2 27h-13Z`} fill="#2d3c52" stroke="none" />
            <path d={`M${x + 4} 71h15m-14 7h13`} stroke="#41536d" />
          </g>
        );
      })}
      <path
        d="M30 86h221m-210 3h30l11 9h21m26 40h15l11-10h42m7-39h42m-47 50h40m-190-6h24l15-12h14m-36 0h12"
        stroke="#415970"
      />
      <circle cx="38" cy="48" r="8" fill="#596c82" stroke="#bfcbd6" />
      <circle cx="38" cy="65" r="8" fill="#596c82" stroke="#bfcbd6" />
      <path d="M36 44h4m-2-2v4m-2 15h4m-2-2v4" stroke="#d9c1a8" />
      <rect x="34" y="90" width="24" height="22" rx="3" fill="#354758" stroke="#8497a9" />
      <path d="M38 94h16v13H38Z" fill="#4c6376" stroke="none" />
      <Chip x={42} y={118} width={26} />
      <Chip x={78} y={127} width={22} />
      <rect x="98" y="96" width="43" height="37" rx="3" fill="#305848" stroke="#83ad96" />
      <path d="M101 132v4m6-4v4m6-4v4m6-4v4m6-4v4m6-4v4m6-4v4" stroke="#bdad7c" />
      <path d="M102 99h27v7h8v22h-35Z" fill="#9aafc2" stroke="#c6d8e7" />
      <path d="M105 102h20m-20 4v18" stroke="#d3e4ee" opacity=".64" />
      <circle cx="133" cy="101" r="3" fill="#5b7780" stroke="#ddc58e" />
      <circle cx="170" cy="103" r="17" fill="#433a43" stroke="#9b827c" />
      <circle cx="170" cy="102" r="12.5" fill="#302f3d" stroke="#715c58" />
      <path d="M159 93v19m-2-12h23l-3 5h-14m8 3h8" stroke="#e1bc7a" stroke-width="1.7" />
      <circle cx="160" cy="137" r="12" fill="#243044" stroke="#7a8fa6" />
      <circle cx="160" cy="136" r="8.6" fill="#2b3a4e" stroke="#43586f" />
      <circle cx="160" cy="136" r="1.8" fill="#17212d" stroke="none" />
      <Chip x={200} y={96} width={37} />
      <Chip x={192} y={120} width={22} />
      <Chip x={222} y={120} width={24} />
      <path d="M190 141h5m6 0h5m6 0h5m6 0h5m6 0h5" stroke="#c8ac73" stroke-width="2" />
      <TerminalBlock x={32} y={149} width={25} pins={3} />
      <TerminalBlock x={61} y={149} width={48} pins={6} />
      <TerminalBlock x={133} y={149} width={27} pins={3} />
      <TerminalBlock x={164} y={149} width={26} pins={3} />
      <TerminalBlock x={194} y={149} width={52} pins={7} />
      <rect x="113" y="144" width="16" height="19" rx="3" fill="#6c849a" stroke="#b8ccd9" />
      <path d="M116 157h10v4h-10Z" fill="#172536" stroke="none" />
      <circle cx="27" cy="158" r="4" fill="#212c3b" stroke="#d8b77f" />
      <circle cx="252" cy="158" r="4" fill="#212c3b" stroke="#d8b77f" />
    </>
  );
}

function KinconyB8Board() {
  return (
    <>
      <path
        d="M35 155h22v9a5 5 0 0 1-5 5H40a5 5 0 0 1-5-5Zm188 0h22v9a5 5 0 0 1-5 5h-12a5 5 0 0 1-5-5Z"
        fill="#817049"
        stroke="#c3a86f"
      />
      <path d="M41 163h10m178 0h10" stroke="#192430" stroke-width="3" />
      <rect x="22" y="19" width="236" height="141" rx="5" fill="#152737" stroke="#628097" />
      <path d="M29 43V26h222v17M29 130v22h222v-22" stroke="#405f70" />
      <TerminalBlock x={68} y={25} width={65} pins={9} />
      <TerminalBlock x={136} y={25} width={51} pins={7} />
      <TerminalBlock x={190} y={25} width={60} pins={8} />
      <TerminalBlock x={72} y={129} width={62} pins={8} />
      <TerminalBlock x={77} y={142} width={62} pins={8} />
      <TerminalBlock x={151} y={142} width={40} pins={5} />
      <rect x="18" y="44" width="244" height="86" rx="3" fill="#222f41" stroke="#7491a8" />
      <path d="M23 49h234m-234 76h234" stroke="#3c556d" />
      <rect x="58" y="72" width="44" height="24" rx="2" fill="#0f1b2c" stroke="#506e88" />
      <path d="M62 76h36" stroke="#314c66" />
      {Array.from({ length: 8 }, (_, channel) => {
        const x = 115 + channel * 12.9;
        return (
          <g key={channel} class="plc-board-relay">
            <circle cx={x} cy="73" r="4.8" fill="#395169" stroke="#94adbf" />
            <path d={`M${x - 1} 74l2.4-3.1`} stroke="#d1dfeb" stroke-width="2" />
            <circle cx={x} cy="91" r="3.15" fill="#824a5b" stroke="#b67784" />
          </g>
        );
      })}
      <text x="231" y="85" fill="#c4d6e6" stroke="none" font-size="12" font-weight="700">
        B8
      </text>
      <circle cx="46" cy="32" r="6" fill="#5e5646" stroke="#c6ad7d" />
      <circle cx="46" cy="143" r="6" fill="#5e5646" stroke="#c6ad7d" />
      <path d="M44.5 32h3m-3 111h3" stroke="#e0c999" stroke-width="2" />
      <circle cx="31" cy="109" r="2.8" fill="#d2b474" stroke="none" />
      <circle cx="42" cy="109" r="2.8" fill="#8bd3a9" stroke="none" />
      <rect x="199" y="137" width="7" height="17" rx="3.5" fill="#101b29" stroke="#88a4bb" />
      <rect x="216" y="131" width="34" height="25" rx="2" fill="#617a90" stroke="#a0b7ca" />
      <path d="M221 135h24v15h-6v3h-12v-3h-6Z" fill="#142234" stroke="#9ab0c3" />
      <path d="M227 137v5m4-5v5m4-5v5m4-5v5" stroke="#d7be82" />
    </>
  );
}

function KinconyB16Board() {
  return (
    <>
      <path
        d="M22 143h22v13a4 4 0 0 1-4 4H26a4 4 0 0 1-4-4Zm214 0h22v13a4 4 0 0 1-4 4h-14a4 4 0 0 1-4-4Z"
        fill="#817049"
        stroke="#c3a86f"
      />
      <path d="M28 154h10m204 0h10" stroke="#192430" stroke-width="3" />
      <rect x="14" y="33" width="252" height="118" rx="5" fill="#152737" stroke="#628097" />
      <path d="M20 53V38h240v15M20 116v29h240v-29" stroke="#405f70" />
      <TerminalBlock x={36} y={38} width={49} pins={9} />
      <TerminalBlock x={88} y={38} width={49} pins={9} />
      <TerminalBlock x={140} y={38} width={45} pins={7} />
      <TerminalBlock x={188} y={38} width={71} pins={10} />
      <TerminalBlock x={49} y={117} width={53} pins={8} />
      <TerminalBlock x={49} y={132} width={53} pins={8} />
      <TerminalBlock x={106} y={117} width={53} pins={8} />
      <TerminalBlock x={106} y={132} width={53} pins={8} />
      <TerminalBlock x={163} y={130} width={49} pins={7} />
      <rect x="10" y="54" width="260" height="64" rx="3" fill="#222f41" stroke="#7491a8" />
      <path d="M15 59h250m-250 54h250" stroke="#3c556d" />
      <rect x="21" y="73" width="37" height="23" rx="2" fill="#0f1b2c" stroke="#506e88" />
      <path d="M25 77h29" stroke="#314c66" />
      <circle cx="26" cy="106" r="2.1" fill="#8bd3a9" stroke="none" />
      <circle cx="34" cy="106" r="2.1" fill="#d2b474" stroke="none" />
      <text x="66" y="72" fill="#c4d6e6" stroke="none" font-size="11" font-weight="700">
        B16
      </text>
      <path d="M92 68h161" stroke="#587187" />
      {Array.from({ length: 16 }, (_, channel) => {
        const x = 68 + channel * 12.35;
        return (
          <g key={channel} class="plc-board-relay">
            <circle cx={x} cy="85" r="3.7" fill="#395169" stroke="#94adbf" />
            <path d={`M${x - 0.9} 86l1.9-2.6`} stroke="#d1dfeb" stroke-width="1.6" />
            <circle cx={x} cy="101" r="2.45" fill="#824a5b" stroke="#b67784" />
          </g>
        );
      })}
      <circle cx="26" cy="44" r="4.3" fill="#5e5646" stroke="#c6ad7d" />
      <circle cx="31" cy="133" r="6" fill="#5e5646" stroke="#c6ad7d" />
      <path d="M24.5 44h3m1.5 89h4" stroke="#e0c999" stroke-width="1.8" />
      <rect x="217" y="126" width="6" height="17" rx="3" fill="#101b29" stroke="#88a4bb" />
      <rect x="229" y="119" width="30" height="27" rx="2" fill="#617a90" stroke="#a0b7ca" />
      <path d="M233 123h22v16h-5v3h-12v-3h-5Z" fill="#142234" stroke="#9ab0c3" />
      <path d="M238 126v5m4-5v5m4-5v5m4-5v5" stroke="#d7be82" />
    </>
  );
}

/** The model name beside this illustration supplies the accessible identity. */
export function PlcBoardIllustration({ boardId }: { boardId?: string | null }) {
  const Art =
    boardId === 'fcplcn-161608-1v0'
      ? CurrentBoard
      : boardId === 'fcplc-080806-3v1'
        ? LegacyBoard
        : boardId === kinconyB8BoardId
          ? KinconyB8Board
          : boardId === kinconyB16BoardId
            ? KinconyB16Board
            : undefined;
  if (!Art) return <BoardArt />;
  return (
    <svg
      class="plc-board-art"
      data-board-art={boardId}
      viewBox="0 0 280 180"
      fill="none"
      stroke-width="1.25"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <ellipse cx="140" cy="166" rx="120" ry="8" fill="#090f1860" stroke="none" />
      <Art />
    </svg>
  );
}
