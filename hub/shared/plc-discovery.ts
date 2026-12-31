/**
 * @file plc-discovery.ts
 * @brief Public board identity in the local hub's PLC search results.
 */
export interface DiscoveredPlc {
  deviceId: string;
  name: string;
  ip: string;
  /** Board metadata is optional for PLC firmware with the original discovery response. */
  boardId?: string;
  boardName?: string;
}

export interface PlcNetwork {
  address: string | null;
  subnet: string | null;
}

export interface PlcScanResult extends PlcNetwork {
  devices: DiscoveredPlc[];
}

/** @brief Identify a supported PLC discovery endpoint. */
export function plcDiscoveryRoute(method: string, path: string) {
  if (method === 'GET' && path === '/plc-discovery/network') return 'network';
  if (method === 'POST' && path === '/plc-discovery/scan') return 'scan';
  if (method === 'POST' && path === '/plc-discovery/add') return 'add';
}
