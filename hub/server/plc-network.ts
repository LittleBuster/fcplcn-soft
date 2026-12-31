/**
 * @file plc-network.ts
 * @brief Resolve the MQTT host on the hub's LAN. Never use a cloud/client address or Docker's bridge.
 */
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { HubConfig } from './config.js';
import { localIpv4 } from './plc-web.js';

type Settings = Pick<HubConfig, 'host' | 'webUpdateDir' | 'lanAddress'>;

/** @brief Select the hub address reachable by PLCs on its LAN. */
export async function hubLanAddress(
  config: Settings,
  interfaces = networkInterfaces,
): Promise<string | null> {
  try {
    if (config.webUpdateDir) {
      // The installer runs on the host. A missing or stale sample must not
      // silently change the target to an address inside the container.
      const path = join(config.webUpdateDir, 'status', 'hub-lan.json');
      const sample = JSON.parse(await readFile(path, 'utf8'));
      if (!Number.isSafeInteger(sample?.sampledAt)) return null;
      const age = Date.now() - sample.sampledAt;
      return age >= -3000 && age <= 30000 ? localIpv4(sample.address) : null;
    }
    // Manual Compose always supplies this value, even for an unspecified bind.
    if (config.lanAddress !== undefined) return localIpv4(config.lanAddress);
    const bound = localIpv4(config.host);
    if (bound) return bound;
    const candidates = new Set<string>();
    for (const [name, entries] of Object.entries(interfaces())) {
      if (/^(?:docker|veth|br-|virbr|utun|tun|tap|wg\d|tailscale|vmnet|vboxnet)/i.test(name))
        continue;
      for (const entry of entries ?? []) {
        if (entry.internal || entry.family !== 'IPv4') continue;
        const address = localIpv4(entry.address);
        if (address) candidates.add(address);
      }
    }
    // A wrong guess would also save the wrong broker address on the PLC.
    return candidates.size === 1 ? [...candidates][0] : null;
  } catch {
    return null;
  }
}
