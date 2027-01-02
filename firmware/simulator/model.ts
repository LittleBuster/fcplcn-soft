/**
 * @file Shared contracts of the in-memory PLC. Snapshots deliberately accept extra fields
 * from older board profiles and partially valid requests used by the validation tests.
 */

/** A wire object before its controller-specific validation, or a dynamic set of overrides. */
export type SimRecord = Record<string, any>;

/** Common part of a controller snapshot. Each driver owns its optional extension fields. */
export interface SimModule extends SimRecord {
  items: SimRecord[];
  revision: number;
  enabled: boolean;
}

/** Hardware operations exposed to the simulated controller drivers. */
export interface SimHardware extends SimRecord {
  snapshot(): SimRecord & { relays: SimRecord[]; inputs: SimRecord[] };
  driveRelay(id: string, value: boolean): string;
  setInputLevel(id: string, value: boolean): void;
  setAnalogInput(id: string, value: number): void;
}

/** Inject a board, time source and optional loopback transport for one simulated PLC. */
export interface SimulatorOptions {
  interactive?: boolean;
  profiles?: SimRecord[];
  boardId?: string;
  fixedBoardId?: string;
  statePath?: string;
  deviceId?: string;
  mac?: string;
  managementToken?: string;
  managementCurrent?: (boot: string, deadline: number) => boolean;
  initialBackup?: SimRecord;
  initialFirmware?: SimRecord;
  onReboot?: () => void;
  onFactoryReset?: () => void;
  sessionNow?: () => number;
  waterUptimeMs?: () => number;
  exchangeRs485Coil?: (request: SimRecord) => SimRecord;
}
