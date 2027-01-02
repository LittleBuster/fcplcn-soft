/**
 * @file types.ts
 * @brief Contracts for the service editor, controller snapshots and PLC API.
 */
declare global {
  interface Window {
    fcplcnConfirm?: (message: string, accept?: string, danger?: boolean) => Promise<boolean>;
  }
}
type HardwareUI = ReturnType<typeof import('./hardware.ts').createHardwareUI>;
type ControllersUI = ReturnType<typeof import('./controllers.ts').createControllersUI>;
type MeteoUI = ReturnType<typeof import('./meteo.ts').createMeteoUI>;
type ThermostatsUI = ReturnType<typeof import('./thermostats.ts').createThermostatsUI>;
type SecurityUI = ReturnType<typeof import('./security.ts').createSecurityUI>;
type TanksUI = ReturnType<typeof import('./tanks.ts').createTanksUI>;
type LeaksUI = ReturnType<typeof import('./leaks.ts').createLeaksUI>;
type IrrigationUI = ReturnType<typeof import('./irrigation.ts').createIrrigationUI>;
type ButtonsUI = ReturnType<typeof import('./buttons.ts').createButtonsUI>;
type SettingsUI = ReturnType<typeof import('./settings.ts').createSettingsUI>;
type Rs485SettingsUI = ReturnType<typeof import('./rs485-settings.ts').createRs485SettingsUI>;
type BackupUI = ReturnType<typeof import('./backup.ts').createBackupUI>;
type FirmwareUI = ReturnType<typeof import('./firmware.ts').createFirmwareUI>;
type BootstrapUI = ReturnType<typeof import('./bootstrap.ts').createBootstrapUI>;
export interface UI extends ReturnType<typeof import('./core.ts').createCoreUI> {
  hardwareActionNotice: HardwareUI['hardwareActionNotice'];
  renderMemoryMetrics: HardwareUI['renderMemoryMetrics'];
  updateHardwarePolling: HardwareUI['updateHardwarePolling'];
  hardwareCommand: HardwareUI['hardwareCommand'];
  bindHeating: ControllersUI['bindHeating'];
  newPowerBinding: ControllersUI['newPowerBinding'];
  controllersActive: ControllersUI['controllersActive'];
  selectControllerView: ControllersUI['selectControllerView'];
  controllerNotice: ControllersUI['controllerNotice'];
  controllerSettings: ControllersUI['controllerSettings'];
  validateControllerSnapshot: ControllersUI['validateControllerSnapshot'];
  acceptControllerSnapshot: ControllersUI['acceptControllerSnapshot'];
  controllerClaims: ControllersUI['controllerClaims'];
  otherPortClaims: ControllersUI['otherPortClaims'];
  ownerLabel: ControllersUI['ownerLabel'];
  controllerOptions: ControllersUI['controllerOptions'];
  renderControllers: ControllersUI['renderControllers'];
  scheduleControllersPoll: ControllersUI['scheduleControllersPoll'];
  updateControllersPolling: ControllersUI['updateControllersPolling'];
  controllerCommand: ControllersUI['controllerCommand'];
  setThermostatEnabled: ControllersUI['setThermostatEnabled'];
  refreshControllerResources: ControllersUI['refreshControllerResources'];
  setControllerEnabled: ControllersUI['setControllerEnabled'];
  reloadController: ControllersUI['reloadController'];
  saveController: ControllersUI['saveController'];
  resetControllersSession: ControllersUI['resetControllersSession'];
  validMeteoAddress: MeteoUI['validMeteoAddress'];
  newMeteoBinding: MeteoUI['newMeteoBinding'];
  createMeteoCard: MeteoUI['createMeteoCard'];
  renderMeteoCard: MeteoUI['renderMeteoCard'];
  requestMeteoScan: MeteoUI['requestMeteoScan'];
  pollMeteoScan: MeteoUI['pollMeteoScan'];
  validateMeteoSettings: MeteoUI['validateMeteoSettings'];
  thermostatNumber: ThermostatsUI['thermostatNumber'];
  thermostatParametersValid: ThermostatsUI['thermostatParametersValid'];
  thermostatRowSaved: ThermostatsUI['thermostatRowSaved'];
  createThermostatCard: ThermostatsUI['createThermostatCard'];
  renderThermostatCard: ThermostatsUI['renderThermostatCard'];
  validateThermostatSettings: ThermostatsUI['validateThermostatSettings'];
  securityCommonSettings: SecurityUI['securityCommonSettings'];
  validIbuttonAddress: SecurityUI['validIbuttonAddress'];
  validateSecuritySettings: SecurityUI['validateSecuritySettings'];
  renderSecurity: SecurityUI['renderSecurity'];
  createSecurityCard: SecurityUI['createSecurityCard'];
  renderSecurityCard: SecurityUI['renderSecurityCard'];
  newTankBinding: TanksUI['newTankBinding'];
  createTankCard: TanksUI['createTankCard'];
  renderTankArt: TanksUI['renderTankArt'];
  renderTankCard: TanksUI['renderTankCard'];
  validateTankSettings: TanksUI['validateTankSettings'];
  createLeakCard: LeaksUI['createLeakCard'];
  renderLeakCard: LeaksUI['renderLeakCard'];
  newLeakBinding: LeaksUI['newLeakBinding'];
  validateLeaksSettings: LeaksUI['validateLeaksSettings'];
  irrigationParametersValid: IrrigationUI['irrigationParametersValid'];
  newIrrigationBinding: IrrigationUI['newIrrigationBinding'];
  validateIrrigationSettings: IrrigationUI['validateIrrigationSettings'];
  createIrrigationCard: IrrigationUI['createIrrigationCard'];
  renderIrrigationCard: IrrigationUI['renderIrrigationCard'];
  createButtonCard: ButtonsUI['createButtonCard'];
  renderButtonCard: ButtonsUI['renderButtonCard'];
  newButtonBinding: ButtonsUI['newButtonBinding'];
  validateButtonsSettings: ButtonsUI['validateButtonsSettings'];
  dirty: SettingsUI['dirty'];
  updateHardwareControls: SettingsUI['updateHardwareControls'];
  fillHardwarePending: SettingsUI['fillHardwarePending'];
  loadBoardProfiles: SettingsUI['loadBoardProfiles'];
  updateControls: SettingsUI['updateControls'];
  setValue: SettingsUI['setValue'];
  fillConfig: SettingsUI['fillConfig'];
  pollStatus: SettingsUI['pollStatus'];
  showLogin: SettingsUI['showLogin'];
  showApp: SettingsUI['showApp'];
  activateTab: SettingsUI['activateTab'];
  activateNetworkView: SettingsUI['activateNetworkView'];
  buildWifi: SettingsUI['buildWifi'];
  buildEthernet: SettingsUI['buildEthernet'];
  buildHub: SettingsUI['buildHub'];
  buildSystem: SettingsUI['buildSystem'];
  buildDisplay: SettingsUI['buildDisplay'];
  loadDisplaySensors: SettingsUI['loadDisplaySensors'];
  loadConfigStorage: SettingsUI['loadConfigStorage'];
  resetRs485Settings: Rs485SettingsUI['resetRs485Settings'];
  loadRs485Settings: Rs485SettingsUI['loadRs485Settings'];
  bindRs485Settings: Rs485SettingsUI['bindRs485Settings'];
  renderBackupPreview: BackupUI['renderBackupPreview'];
  clearBackupSelection: BackupUI['clearBackupSelection'];
  downloadBackup: BackupUI['downloadBackup'];
  selectBackupFile: BackupUI['selectBackupFile'];
  restoreBackup: BackupUI['restoreBackup'];
  initializeFirmwareUI: FirmwareUI['initializeFirmwareUI'];
  loadFirmwareStatus: FirmwareUI['loadFirmwareStatus'];
  resetFirmwareUI: FirmwareUI['resetFirmwareUI'];
  confirmAction: BootstrapUI['confirmAction'];
  start: BootstrapUI['start'];
}
export interface Named {
  id: string;
  name: string;
}
export interface Target {
  deviceId: string;
  itemId: string;
  name: string;
  itemName: string;
  kind: string;
  online: boolean;
}
export interface Resource {
  id: string;
  kind: string;
  ownerController: string;
  ownerId: string;
  ownerName: string;
  conflict: boolean;
}
export interface Claim {
  portId: string;
  controllerId: string;
  ownerId: string;
  name: string;
  sensorType?: string;
  address?: string;
}
export interface Remote extends Named {
  deviceName: string;
  available: boolean;
  temperatureC: number;
  ageMs: number;
}
export interface OptionEntry {
  label: string;
  id: string;
  group?: string;
  disabled?: boolean;
}
export interface ButtonCommand {
  address: number | null;
  channel: number | null;
  action: string;
}
export interface Modbus {
  address: number | null;
  channel: number | null;
  function: number | null;
  temperatureRegister: number | null;
  temperatureScale: number | null;
  humidityRegister: number | null;
  humidityScale: number | null;
  sensorModel?: string;
}
export interface LeakSensor extends Named {
  inputId: string;
  contact: string;
  wet?: boolean;
  latched?: boolean;
  error?: string;
}
export interface MeteoScan {
  complete?: boolean;
  itemId?: string;
  devices: { address: string; temperatureC: number }[];
  busy: boolean;
  error?: string;
}
export interface KeyScan {
  busy: boolean;
  complete?: boolean;
  addresses: string[];
  error?: string;
}
export interface Security {
  sirenRelayId: string;
  readerPortId: string;
  entryDelaySeconds: number;
  exitDelaySeconds: number;
  keys: (Named & { address: string })[];
}
export interface Protection {
  targetC: number;
  deltaC: number;
  delaySeconds: number;
  restartOffSeconds: number;
  restart: boolean;
  notify: boolean;
  powerLineId?: string;
}
export interface Heating {
  boilerRelayId: string;
  pumpRelayId: string;
  valveOpenDelaySeconds: number;
  floorThermostatIds: string[];
  airThermostatIds: string[];
  floorProbes?: { thermostatId: string; meteoId: string }[];
  restartRelayId?: string;
  supplyMeteoId?: string;
  returnMeteoId?: string;
  pumpSupplyMeteoId?: string;
  pumpReturnMeteoId?: string;
  pumpOnDelaySeconds?: number | null | '';
  pumpOffDelaySeconds?: number | '';
  boilerProtection?: Protection;
  enabled?: boolean;
}
export type ProtectionDraft = {
  [K in keyof Protection]: Protection[K] extends number ? number | string : Protection[K];
};
export interface HeatingDraft extends Omit<
  Heating,
  'valveOpenDelaySeconds' | 'pumpOnDelaySeconds' | 'pumpOffDelaySeconds' | 'boilerProtection'
> {
  valveOpenDelaySeconds: number | string;
  pumpOnDelaySeconds?: number | string | null;
  pumpOffDelaySeconds?: number | string;
  boilerProtection?: ProtectionDraft;
}
export interface Bus {
  baudRate: number;
  parity: string;
  stopBits: number;
}
export interface ChannelMapping {
  channel: number;
  source?: string;
  itemId?: string;
  meteoId?: string;
  metric: string;
}
export interface ControlMapping {
  channel: number;
  controller: string;
  itemId: string;
}
export interface Server {
  enabled: boolean;
  address: number;
  channels: ChannelMapping[];
  controls?: ControlMapping[];
}
export interface Diagnostic {
  supported: boolean;
  mode: string;
  error?: string;
  addresses: {
    address: number;
    lastReplyAgeMs: number | null;
    replies: number;
    timeouts: number;
    crcErrors: number;
    exceptions: number;
    otherErrors: number;
  }[];
  channels: { channel: number; value: number | null }[];
  probe: {
    id: number;
    pending: boolean;
    error?: string;
    value: number;
    address: number;
    register: number;
  };
}
export interface Ports {
  relays: string[];
  inputs: string[];
  sensors: string[];
  analogInputs?: string[];
  rs485?: boolean;
  rs485Client?: boolean;
  rs485Control?: boolean;
  rs485ControllerSources?: boolean;
  rs485CpuTemperature?: boolean;
  rs485Diagnostics?: boolean;
  rs485FcplcnPreset?: boolean;
}
/** @brief Fields available to a controller's item editor after module-specific validation. */
export interface Item extends Named {
  inputId: string;
  relayId: string;
  sensorType: string;
  entryDelay: boolean;
  portId: string;
  address: string;
  modbus?: Modbus;
  ntc?: { beta: number | null; referenceMv: number | null };
  meteoId: string;
  mode: string;
  setpointC: number | string;
  hysteresisC: number | string;
  minOnSeconds: number | string;
  minOffSeconds: number | string;
  tankId: string;
  days: number[];
  startTime: string;
  durationMinutes: number | string;
  pumpRelayId: string;
  valveRelayId: string;
  levelInputs: string[];
  fillLevel: number;
  rs485?: ButtonCommand;
  targetDeviceId?: string;
  targetKind?: string;
  targetItemId?: string;
  sensors: LeakSensor[];
  phaseCount: number;
  notify: boolean;
  inputIds: string[];
}
export interface Reading extends Item {
  devices?: MeteoScan['devices'];
  durationMinutes: number;
  setpointC: number;
  hysteresisC: number;
  enabled: boolean;
  available: boolean;
  actual: boolean;
  state: boolean;
  error: string;
  status: string;
  active: boolean;
  latched: boolean;
  closed: boolean;
  pressed: boolean;
  rs485Pending: boolean;
  temperatureC: number;
  humidityPct: number;
  ageMs: number;
  demand: boolean;
  valveActual: boolean;
  ready: boolean;
  holdReason: string;
  holdRemainingSeconds: number;
  inhibited: boolean;
  inputAvailable: boolean;
  inputError: string;
  inputLevel: boolean;
  usingCachedTemperature: boolean;
  sensorAvailable: boolean;
  remainingSeconds: number;
  levelPct: number;
  levelsWet: boolean[];
  pumpActual: boolean;
  valveOpen: boolean;
  closeSequence?: number;
  waterAvailable: boolean;
  wet: boolean;
  minOnSeconds: number;
  minOffSeconds: number;
  phasePresent: boolean[];
  phaseAlarms: boolean[];
}
export interface Snapshot extends Heating, Security {
  revision: number;
  expectedBootId?: string;
  expectedConnectionGeneration?: number;
  commandRevisionVersion: number;
  enabled: boolean;
  supported: boolean;
  items: Reading[];
  ports: Ports;
  armed: boolean;
  triggered: boolean;
  readyToArm: boolean;
  armBlockReason: string;
  phase: string;
  remainingSeconds: number;
  enrollmentRemainingSeconds: number;
  reader: { available: boolean; error: string; present: boolean; waitingForRelease?: boolean };
  lastKeyError?: string;
  inhibited: boolean;
  hubSync: { version: number; connected: boolean; busy: boolean };
  thermostats: Reading[];
  boilerActual: boolean;
  boilerDemand: boolean;
  pumpActual: boolean;
  pumpDemand: boolean;
  boilerProtectionState: string;
  boilerProtectionAlarm: boolean;
  boilerProtectionAvailable: boolean;
  boilerProtectionRestartState: string;
  supplyTemperatureC: number | null;
  returnTemperatureC: number | null;
  pumpSupplyTemperatureC: number | null;
  pumpReturnTemperatureC: number | null;
  pumpDelayState: string;
  remoteMeteo: Remote[];
  remoteTanks: Remote[];
  remotePowerLines: Remote[];
  targets: Target[];
  rs485?: Bus;
  rs485Server?: Server;
  error: string;
  rs485Objects: Record<string, (Named & { levelCount?: number })[]>;
}
export type ControllerId =
  | 'lights'
  | 'sockets'
  | 'thermostats'
  | 'heating'
  | 'meteo'
  | 'irrigation'
  | 'tanks'
  | 'leaks'
  | 'buttons'
  | 'security'
  | 'power';
export type Controllers = Record<ControllerId, Snapshot> & { resources: Resource[] };
export interface Controller {
  id: ControllerId;
  title: string;
  dirtyKey: string;
  data?: string;
  singular?: string;
  object?: string;
  empty?: string;

  common?: Security | null;
  scan?: KeyScan | null;
  remoteMeteo?: Remote[];
  remoteTanks?: Remote[];
  remotePowerLines?: Pick<Remote, 'name' | 'id' | 'deviceName'>[];
  buttonTargets?: Target[];
  snapshot: Snapshot | null;
  baseBootId?: string;
  baseRevision: number | null;
  baseItems: string;
  loaded: boolean;
  fresh: boolean;
  errors: Map<string, string>;
  uncertain: Set<string>;
  conflict: boolean;
  notice: string;
  noticeKind: string;
}
export interface HeatingModel extends Controller {
  isHeating: true;
  isPower?: never;
  isSecurity?: never;
  isMeteo?: never;
  isIrrigation?: never;
  isTank?: never;
  isButtons?: never;
  isLeaks?: never;
  isThermostat?: never;
  draft: HeatingDraft;
}
export interface ItemModel extends Controller {
  isHeating?: false;
  isPower?: boolean;
  isSecurity?: boolean;
  isMeteo?: boolean;
  isIrrigation?: boolean;
  isTank?: boolean;
  isButtons?: boolean;
  isLeaks?: boolean;
  isThermostat?: boolean;
  draft: Item[];
  empty: string;
  data: string;
  singular: string;
  object: string;
}
export type Model = HeatingModel | ItemModel;
export interface Profile {
  boardId: string;
  boardName: string;
  legacyIds: string[];
}
export interface Display {
  roomSensorId?: string;
  floorSensorId?: string;
}
export interface AccessPoint {
  enabled: boolean;
  ssid: string;
  passwordSet: boolean;
  channel: number;
  ip: string;
  netmask: string;
  clients: number;
}
export interface Wifi {
  enabled: boolean;
  ap: AccessPoint;
  sta: {
    enabled: boolean;
    ssid: string;
    connected: boolean;
    ip: string;
    rssi: number;
    passwordSet: boolean;
    error: string;
  };
}
export interface Ethernet {
  enabled: boolean;
  dhcp: boolean;
  mac: string;
  ip: string;
  netmask: string;
  gateway: string;
  dns: string;
  linkUp: boolean;
  error: string;
}
export interface Linux {
  host: string;
  port: number;
  username: string;
  passwordSet: boolean;
  connected: boolean;
  error: string;
}
export interface HardwareStatus extends Profile {
  displayUi: string;
  profileLocked: boolean;
  configuredBoardId: string;
  rebootRequired: boolean;
  capabilities: { ethernet: boolean; inputs: number; relays: number };
  peripherals: Peripherals;
}
export interface Config {
  expectedBootId?: string;
  revision: number;
  device: Named & { mac: string };
  wifi: Wifi;
  ethernet: Ethernet;
  linux: Linux;
  user: { username: string };
  time: {
    timezone: string;
    ntpServer: string;
    ntpEnabled: boolean;
    valid: boolean;
    localTime: string;
    unixTime: number;
    source: 'manual' | 'ntp' | 'rtc' | 'unset';
    externalRtcPresent: boolean;
  };
  hardware: HardwareStatus;
  display: Record<string, Display>;
}
export interface Status extends Config {
  system: { chipTemperatureC: number; memory: Memory };
  firmwareVersion: string;
  uptimeSec: number;
}
export interface Backup {
  format: string;
  version: number;
  product: string;
  boardId: string;
  config: Config;
  controllers: Controllers;
  user: { username: string; algorithm: string; iterations: number; salt: string; hash: string };
}
export interface ConfigStorage {
  source: 'sd' | 'nvs';
  effectiveTarget: 'sd' | 'nvs';
  target: string;
  sdAvailable: boolean;
}
export interface Firmware {
  expectedBootId?: string;
  expectedConnectionGeneration?: number;
  supported: boolean;
  maxSize: number;
  state: string;
  version: string;
  pendingReboot: boolean;
  imageId: string;
  runningPartition: string;
  targetImageId: string;
  targetPartition: string;
  received: number;
}
export type Memory = Record<
  string,
  { freeBytes: number; minimumFreeBytes: number; largestFreeBlockBytes: number } | null
>;
export interface Flash {
  totalBytes: number;
  imageBytes: number;
  appPartitionBytes: number;
  appPartitionLabel: string;
}
export interface Channel {
  id: string;
  error: string;
  valid: boolean;
  value: boolean;
  pin: number;
  expander: string;
  address: number;
}
export interface I2c {
  id: string;
  addresses: number[];
  error: string;
  ready: boolean;
  scanning: boolean;
  updatedAtMs: number;
  sclGpio: number;
  sdaGpio: number;
}
export interface Peripheral {
  model: string;
  address: number;
  busId: string;
  i2cBus: string;
}
export interface Storage extends Peripheral {
  payloadBytes: number;
  usedBytes: number;
  capacityBytes: number;
  available: boolean;
  valid: boolean;
  type: string;
  bus: string;
  error: string;
}
export interface Card {
  clockGpio: number;
  commandGpio: number;
  csGpio: number;
  dataGpio: number;
  detectGpio: number;
  interface: string;
  spiBus: number;
}
export interface CardUsage {
  error: string;
  freeBytes: number;
  totalBytes: number;
  state: string;
}
export interface AnalogChannel {
  channel: number;
  min: number;
  max: number;
  unit: string;
  gpio: number;
  id: string;
}
export interface Adc extends Peripheral {
  inputs: AnalogChannel[];
}
export interface Analog {
  id: string;
  fresh: boolean;
  valid: boolean;
  value: number;
  error: string;
}
export interface Axes {
  x: number;
  y: number;
  z: number;
}
interface Screen extends Peripheral {
  width: number;
  height: number;
}
export interface Peripherals {
  adc: Adc;
  eeprom: Storage;
  oled: Screen;
  lcd: Screen;
  touch: Peripheral;
  ioHelper: Peripheral;
  sdCard: Card;
  imu: Peripheral;
  can: { model: string; txGpio: number; rxGpio: number };
}
export interface Hardware {
  expectedBootId?: string;
  relayConfig?: string;
  sensors: { id: string; gpio: number; error: string }[];
  leds: (Channel & { gpio: number })[];
  pinMap: { name: string; direction: string; gpio: number }[];
  lcdReady: boolean;
  touchReady: boolean;
  ioHelper: { batteryVolts: number; ready: boolean; recoveries: number; lcdResetObserved: boolean };
  imu: { valid: boolean; accelerationG: Axes; angularRateDps: Axes };
  error: string;
  initialized: boolean;
  relays: Channel[];
  inputs: Channel[];
  i2c: I2c[];
  flash: Flash;
  analogInputs: Analog[];
  peripherals: Peripherals;
  sdCard: CardUsage;
  stateStorage: Storage;
  rtc: Peripheral & {
    present: boolean;
    valid: boolean;
    unixTime: number;
    localTime: string;
    error: string;
  };
  can: { running: boolean; bitrate: number; listenOnly: boolean };
}
export interface State {
  authenticated: boolean;
  config: Config | null;
  dirty: Set<string>;
  formEdits: Map<string, number>;
  timer: number | null;
  polling: boolean;
  noticeKey: string;
  networkChangedAt: number;
  profiles: Profile[];
  profilesLoaded: boolean;
  profilesLoading: boolean;
  hardwareSaving: boolean;
  hardwareStatus: HardwareStatus | null;
  sessionVersion: number;
  activeTab: string;
  networkView: string;
  backupDocument: Backup | null;
  backupFilename: string;
  backupBusy: string;
  backupReadVersion: number;
  ioSnapshot: Hardware | null;
  ioFresh: boolean;
  ioTimer: number | null;
  ioGeneration: number;
  ioPending: Promise<void> | null;
  ioActionBusy: boolean;
  ioActionId: string;
  ioRelayErrors: Map<string, string>;
  ioUncertainRelays: Set<string>;
  controllersView: string;
  controllersTimer: number | null;
  controllersGeneration: number;
  controllersPending: Promise<void> | null;
  controllersLoadError: string;
  controllersBusy: boolean;
  controllersAction: { controllerId: string; kind: string; id: string } | null;
  controllerResources: Resource[];
  meteoScans: Map<string, MeteoScan>;
  meteoScanQueue: Map<string, string>;
  initialIrrigationRule?: string;
}
export interface VisualOptions {
  interactive?: boolean;
  onActivate?: () => void;
}
export interface Visual {
  icon?: string;
  tone?: string;
  state?: string;
  pending?: boolean;
  disabled?: boolean;
  pressed?: boolean | string;
  label?: string;
  caption?: string;
  detail?: string;
  number?: string | number;
}
export interface Replies {
  '/config': Config;
  '/status': Status;
  '/config-storage': ConfigStorage;
  '/board-profiles': Profile[];
  '/controllers': Controllers;
  '/config/backup': Backup;
  '/hardware': Hardware;
  '/firmware': Firmware;
  '/network/rs485/diagnostics': Diagnostic;
}
export interface Commands {
  '/config': { revision: number; networkRestart: boolean; rebootRequired: boolean };
  '/config-storage': ConfigStorage;
  '/hardware/relay': { hardware: Hardware };
  '/network/rs485/probe': { id: number };
  '/firmware/begin': { uploadId: string; chunkSize: number };
  '/firmware/chunk': { received: number };
  '/firmware/finish': {
    rebootRequired: boolean;
    targetPartition: string;
    imageId: string;
    version: string;
  };
  '/config/factory-reset': { rebootRequired: boolean };
  '/controllers/security/scan': KeyScan & { portId: string };
  '/controllers/meteo/scan': MeteoScan & { complete: boolean; portId: string };
  '/config/restore': { accountFromFile: boolean; rebootRequired: boolean };
}
export type Reply<P extends string> = P extends keyof Replies ? Replies[P] : Snapshot;
export type Command<P extends string> = { ok: boolean } & (P extends keyof Commands
  ? Commands[P]
  : P extends `/controllers/${string}`
    ? Snapshot
    : object);
