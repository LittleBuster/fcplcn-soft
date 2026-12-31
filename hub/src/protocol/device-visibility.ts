/**
 * @file device-visibility.ts
 * @brief Persist explicit unlinks across hub restarts and MQTT retained messages.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { identifier, object } from './registry-state.js';

export type DeviceVisibilityState = 'cleanup-pending' | 'cleanup-complete' | 'awaiting-heartbeat';

/** @brief Persist forgotten devices and MQTT cleanup state across restarts. */
export class DeviceVisibility {
  private readonly file?: string;
  private readonly states = new Map<string, DeviceVisibilityState>();

  /** @brief Restore PLC visibility preferences for this installation if storage is configured. */
  constructor(productId: string, dataDir?: string) {
    if (!dataDir) return;
    this.file = join(dataDir, 'plc-visibility.json');
    let content: string;
    try {
      content = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    const stored: unknown = JSON.parse(content);
    if (!object(stored)) throw new Error('Некорректный список отключённых PLC');
    for (const [id, value] of Object.entries(stored)) {
      const state = value === 'unlinked' ? 'cleanup-pending' : value;
      if (
        !identifier(id, 104) ||
        !id.startsWith(`${productId}-`) ||
        (state !== 'cleanup-pending' &&
          state !== 'cleanup-complete' &&
          state !== 'awaiting-heartbeat')
      )
        throw new Error('Некорректная запись об отключённом PLC');
      this.states.set(id, state);
    }
  }

  /** @brief Read the remembered visibility for a PLC. */
  get(id: string): DeviceVisibilityState | undefined {
    return this.states.get(id);
  }

  /** @brief List devices still awaiting retained-topic cleanup. */
  pendingCleanups(): string[] {
    return [...this.states].filter(([, state]) => state === 'cleanup-pending').map(([id]) => id);
  }

  /** @brief Persist a device visibility transition. */
  set(id: string, state?: DeviceVisibilityState): void {
    const previous = this.states.get(id);
    if (state === previous) return;
    if (state) this.states.set(id, state);
    else this.states.delete(id);
    if (!this.file) return;

    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.states)), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(temporary, this.file);
    } catch (error) {
      if (previous) this.states.set(id, previous);
      else this.states.delete(id);
      throw error;
    } finally {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Keep the original write error if filesystem permissions changed mid-operation.
      }
    }
  }
}
