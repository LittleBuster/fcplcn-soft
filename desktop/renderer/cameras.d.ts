/**
 * @file cameras.d.ts
 * @brief Mounting contracts for camera and security panels.
 */
import type { Bridge, Home, Notify, Monitor, Channel, Dashboard } from '../model.js';
interface CameraOptions {
  home: Home;
  api: Bridge;
  expired: () => void;
  notify?: Notify;
  status?: (connected: boolean) => void;
  monitor?: Monitor;
}
export interface SecurityPanel {
  update(input: {
    online: boolean;
    houseSecurity?: Dashboard['houseSecurity'];
    channels: Channel[];
  }): void;
  unmount(): void;
}
/** @brief Attach a camera or security view and return its cleanup handle. */
export function mountCameras(
  container: HTMLElement,
  options: CameraOptions & {
    security: { initialDeviceId?: string; toggle: (id: string, expected: boolean) => void };
  },
): SecurityPanel;
/** @brief Attach a camera or security view and return its cleanup handle. */
export function mountCameras(container: HTMLElement, options: CameraOptions): () => Promise<void>;
