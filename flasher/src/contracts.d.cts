/**
 * @file contracts.d.cts
 * @brief Shared serial, firmware, update and IPC contracts for FCPLCn Flasher.
 */
export type Action = 'tools' | 'build' | 'flash' | 'clean';
export type Operation = { action: Action; running: boolean };
export type BinaryInfo = {
  name: string;
  size: number;
  kind: 'full' | 'app';
  version: string;
  sha256: string;
};
export type FirmwareImage = Pick<BinaryInfo, 'kind'> & {
  segments: { offset: string; data: Buffer }[];
};
export type RunOptions = {
  profile?: string;
  source?: string;
  bundleSha256?: string;
  port?: string;
  portIdentity?: string;
  baud?: number;
  monitorBaud?: number;
  binaryId?: string;
};
export type Diagnostic = { message: string; file?: string; line?: number; column?: number };
export type Result = {
  ok: boolean;
  code: number;
  error?: string;
  diagnostics?: Diagnostic[];
  monitorError?: string;
  binaryInvalid?: boolean;
  portInvalid?: boolean;
};
export type Progress = {
  label: string;
  phase?: 'prepare' | 'configure' | 'compile' | 'package' | 'flash' | 'tools' | 'clean';
  action?: Action;
  completed?: number;
  total?: number;
  percent?: number;
  retry?: boolean;
  jobs?: number;
  baud?: number;
  detail?: string;
};
export type ProgressHandler = (event: Progress) => void;

export type PortInfo = {
  path: string;
  serialNumber?: string;
  manufacturer?: string;
  vendorId?: string;
  productId?: string;
  pnpId?: string;
  locationId?: string;
  description?: string;
  friendlyName?: string;
};
export type ListedPort = PortInfo & { identity: string };
export type SerialState = {
  connected: boolean;
  connecting: boolean;
  port: string | null;
  baud: number | null;
  sessionId?: number | null;
  error?: string;
};
export type Ending = 'lf' | 'cr' | 'crlf' | 'none';
export type DownloadProgress = { phase: 'download' | 'verify'; received: number; total: number };
export type UpdateProgress = DownloadProgress | { phase: 'install' | 'restart'; detail: string };
export type UpdateInfo = {
  currentVersion: string;
  available: boolean;
  error?: string;
  installError?: string;
  version?: string;
  size?: number;
  releaseUrl?: string;
};
export type UpdateResult = { ok: boolean; cancelled?: boolean; error?: string };
export type Info = Awaited<ReturnType<import('./firmware.cjs').FirmwareService['info']>> & {
  product: { name: string; fullName: string; id: string };
  platform: NodeJS.Platform;
};
type Listen<T> = (callback: (event: T) => void) => () => void;
/** @brief Operations and subscriptions available to the isolated renderer through preload. */
export interface FlasherApi {
  info(): Promise<Info>;
  ports(): Promise<ListedPort[]>;
  chooseSource(): Promise<Info | null>;
  chooseBinary(): Promise<BinaryInfo | null>;
  run(action: Action, options: RunOptions): Promise<Result>;
  stop(): Promise<void>;
  updateCheck(): Promise<UpdateInfo>;
  updateStart(): Promise<UpdateResult>;
  updateCancel(): Promise<void | false | UpdateResult>;
  rendererReady(): Promise<void>;
  serialOpen(port: string, baud: number, identity: string): Promise<SerialState>;
  serialClose(): Promise<SerialState>;
  serialSend(text: string, ending: Ending): Promise<void>;
  copy(text: string): Promise<void>;
  onOutput: Listen<string>;
  onProgress: Listen<Progress>;
  onUpdateProgress: Listen<UpdateProgress>;
  onOperation: Listen<Operation>;
  onSerialData: Listen<string>;
  onSerialState: Listen<SerialState>;
  onFlashed: Listen<{ port: string; monitorBaud: number }>;
}
declare global {
  interface Window {
    fcplcn: FlasherApi;
  }
}
