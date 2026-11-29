/** @file Public board identity in the local hub's PLC search results. */
export interface DiscoveredPlc {
  deviceId: string;
  name: string;
  ip: string;
  /** Board metadata is optional for PLC firmware with the original discovery response. */
  boardId?: string;
  boardName?: string;
}

export interface PlcScanResult {
  address: string | null;
  subnet: string | null;
  devices: DiscoveredPlc[];
}
