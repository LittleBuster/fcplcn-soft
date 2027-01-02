/**
 * @file model.d.ts
 * @brief Shared data contracts between Home processes and views.
 */
/** Transport data is projected explicitly before it reaches Home; responses vary by PLC module. */
export type WireObject = Record<string, any>;
export interface User {
  id: string;
  name: string;
  username: string;
  isAdmin: boolean;
  email?: string | null;
  avatar?: string | null;
  avatarVersion?: string;
  notificationsEnabled?: boolean;
  totpEnabled?: boolean;
  homeIds?: string[];
}
export interface Home {
  id: string;
  name: string;
  illustration: string;
  role: string;
  canConfigure: boolean;
  securityControl: boolean;
}
export interface TileLayout {
  order: string[];
  revision: number;
}
export interface MeterReading {
  id: string;
  name: string;
  temperatureC: number | null;
}
export interface Channel {
  icon?: string;
  id: string;
  deviceId: string;
  deviceName: string;
  itemId: string;
  controller: string;
  name: string;
  room: string;
  online: boolean;
  writable: boolean;
  value: boolean | null;
  actual?: boolean | null;
  mode?: string;
  triggered?: boolean | null;
  phase?: string | null;
  siren?: boolean | null;
  remaining?: number | null;
  reason?: string;
  zones?: WireObject[];
  valveOpen?: boolean | null;
  valveActual?: boolean | null;
  pumpActual?: boolean | null;
  boilerActual?: boolean | null;
  phasePresent?: (boolean | null)[];
  canClose?: boolean;
  closeBase?: string;
  canOpen?: boolean;
  setpointWritable?: boolean;
  commandBase?: string;
  temperatureC?: number | null;
  setpointC?: number | null;
  humidityPct?: number | null;
  levelPct?: number | null;
  supplyTemperatureC?: number | null;
  returnTemperatureC?: number | null;
  pumpSupplyTemperatureC?: number | null;
  pumpReturnTemperatureC?: number | null;
  floorTemperatures?: MeterReading[];
  tile?: WireObject;
}
export interface Scene {
  id: string;
  name: string;
  description: string;
  writable: boolean;
  commandBase?: string;
  appearance?: { icon: string; color: string };
  schedule?: { enabled: boolean };
}
export interface Source {
  deviceId: string;
  itemId: string;
  deviceName: string;
  itemName: string;
}
export interface Dashboard {
  online: boolean;
  plcs: { id: string; name: string; online: boolean }[];
  devices: Channel[];
  scenes: Scene[];
  pult?: { temperatureSource?: Source; secondaryTemperatureSource?: Source };
  houseSecurity?: {
    devices: {
      enabled: boolean;
      configured: boolean;
      online: boolean;
      phase: string;
      status: string;
      actualArmed: boolean | null;
    }[];
    lastEvent?: unknown;
    busy?: boolean;
    error?: string;
    desiredArmed?: boolean | null;
  };
}
export interface Account {
  warning?: string;
  user: User;
  homes: Home[];
  homeId?: string;
  passwordPrompt?: boolean;
  origin?: string;
}
export interface ChannelCommand {
  id?: string;
  value?: boolean;
  setpointC?: number;
  commandBase?: string;
  sceneId?: string;
  open?: boolean;
}
export interface People {
  users: (User & { homeIds: string[] })[];
  homes: Home[];
}
export interface ThermostatPoint {
  at: string;
  temperatureC: number | null;
  setpointC: number | null;
}
export interface HistoryPoint {
  at: string;
  hour: string;
  temperatureC: number | null;
  humidityPct: number | null;
  floor?: MeterReading[];
  boilerSupplyC?: number | null;
  boilerReturnC?: number | null;
  pumpSupplyC?: number | null;
  pumpReturnC?: number | null;
}
export interface Interval {
  from: string;
  to: string;
  phases: (boolean | null)[];
  relayOn?: boolean | null;
  boilerOn?: boolean | null;
  pumpOn?: boolean | null;
}
export interface History {
  from: string;
  to: string;
  period: string;
  sampleIntervalMs: number;
  points: HistoryPoint[];
  intervals: Interval[];
  circuits: { id: string; name: string }[];
  outputs: {
    kind: 'lights' | 'sockets' | 'irrigation' | 'tanks';
    id: string;
    name: string;
    onMs: number;
    observedMs: number;
    starts: number;
  }[];
  devices: { id: string; name: string }[];
  outages: { deviceId: string; offlineAt: string; onlineAt?: string }[];
  truncated?: boolean;
}
export interface Progress {
  phase: string;
  detail: string;
  received: number;
  total: number;
}
export interface Notice {
  code?: string;
  message?: string;
  status?: number;
}
export type Notify = (message: string, failed?: boolean) => void;
export type Modal = (title: string, body: string, handler?: () => unknown) => void;
export interface Monitor {
  homes: Home[];
  homeId: string;
  cameraId?: string;
  screenId: number;
}
export interface TemperatureReading {
  sensor?: Channel;
  source?: Source;
  deviceName?: string;
  name?: string;
  label?: string;
}
export interface Layout extends TileLayout {
  position?: number;
  request: number;
  stamp: number;
  error?: Notice | null;
  saving?: boolean;
}
export type Bridge = import('./preload.cjs').HomeBridge;
export type Chart = Omit<
  ReturnType<typeof import('./renderer/reports.mjs').report>,
  'truncated'
> & {
  category: string;
  selected: Set<string>;
  period: string;
  errors: string[];
  truncated?: boolean;
  loading: boolean;
  signature?: string;
  stamp?: number;
};
export interface State extends Account {
  api: Bridge;
  demo: boolean;
  home: Home;
  tab: string;
  layouts: Map<string, Layout>;
  host: string;
  filter: string;
  room: string;
  filteredPosition: number;
  hours: number;
  history: ThermostatPoint[] | null;
  selected?: string | null;
  adminSection?: string;
  afterHomeSelection?: string;
  cameraOnline?: boolean;
  panelOnline?: boolean;
  unread?: number;
  loading: boolean;
  stamp?: number | null;
  homesStamp: number;
  historyStamp?: number;
  historyProblem?: string;
  problem?: string;
  avatar?: string | null;
  avatarFailed?: boolean;
  avatarVersion?: string;
  avatarLoad?: Promise<void>;
  objects?: Map<string, Dashboard | null>;
  report?: Chart;
  users?: People | null;
  events?: WireObject[] | null;
  pendingId?: string;
  pendingScene?: boolean;
  data?: Dashboard | null;
  dashboard?: { summary: string; grid: string; top: string; bottom: string } | null;
}
declare global {
  interface Window {
    homeCloud: Bridge;
  }
}
export interface CloudSession {
  origin: string;
  abort: AbortController;
  cookie: string;
  csrf: string;
  user: User;
  snapshots: Map<string, { data: WireObject | undefined }>;
  homes: Home[];
  accountRevision: number;
  homeRevision: number;
  notificationSinceUs?: number;
  passwordPrompt?: boolean;
  updatingAccount?: boolean;
  busy?: { scene?: boolean; command?: boolean };
  savingImage?: boolean;
  notifications?: { reconnect(): void; stop(): void };
}
