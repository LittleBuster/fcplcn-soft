/**
 * @file web-update.ts
 * @brief Pause local automation while the host applies a hub update.
 */
import { HostUpdates } from '../shared/node/web-update.js';
import type { HubConfig } from './config.js';
import type { HubControl } from './control.js';

/** @brief Connect the hub web interface to the host update service. */
export class WebUpdates extends HostUpdates {
  /** @brief Pass the hub release identity and maintenance callback to the host updater. */
  constructor(config: HubConfig, controls: HubControl) {
    super({
      role: 'hub',
      webUpdateDir: config.webUpdateDir,
      release: config.release,
      version: config.hubVersion,
      demo: config.mode === 'demo',
      holdMaintenance: () => controls.holdMaintenance(),
    });
  }
}
