/** @file Remember which PLCs must report before a scenario may open the water. */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { identifier, object } from './registry-state.js';

const maxPlcs = 256;

export class LeakProtectionRoster {
  private readonly file?: string;
  private readonly plcs = new Map<string, boolean>();
  private unreadable = false;
  private dirty = false;

  constructor(
    private readonly productId: string,
    directory?: string,
  ) {
    if (!directory) return;
    this.file = join(directory, 'leak-protection-plcs.json');
    try {
      const value: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!object(value) || Object.keys(value).length > maxPlcs)
        throw new Error('Invalid leak protection roster');
      for (const [id, required] of Object.entries(value)) {
        if (!this.validId(id) || typeof required !== 'boolean')
          throw new Error('Invalid leak protection PLC');
        this.plcs.set(id, required);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.unreadable = true;
    }
  }

  get available(): boolean {
    return !this.unreadable && !this.dirty && this.plcs.size <= maxPlcs;
  }

  get required(): string[] {
    return [...this.plcs].filter(([, required]) => required).map(([id]) => id);
  }

  remember(ids: readonly string[]): void {
    for (const id of ids) if (this.validId(id) && !this.plcs.has(id)) this.set(id, true);
    this.save();
  }

  observe(id: string, required: boolean): void {
    this.set(id, required);
    this.save();
  }

  forget(id: string): void {
    if (this.plcs.delete(id)) this.dirty = true;
    this.save();
  }

  private set(id: string, required: boolean): void {
    if (this.plcs.get(id) === required) return;
    this.plcs.set(id, required);
    this.dirty = true;
  }

  private validId(id: string): boolean {
    return identifier(id, 104) && id.startsWith(`${this.productId}-`);
  }

  private save(): void {
    if (!this.dirty || this.unreadable || this.plcs.size > maxPlcs) return;
    if (!this.file) {
      this.dirty = false;
      return;
    }
    const directory = dirname(this.file);
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.plcs)), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(temporary, this.file);
      const parent = openSync(directory, 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
      this.dirty = false;
    } catch {
      // Automatic opening stays unavailable until a later observation saves the roster.
    } finally {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The failure to save is already reflected in availability.
      }
    }
  }
}
