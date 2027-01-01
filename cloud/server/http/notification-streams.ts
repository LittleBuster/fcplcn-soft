/**
 * @file notification-streams.ts
 * @brief SSE only signals that an authenticated inbox should be refreshed. Never stream the payload.
 */
import type { ServerResponse } from 'node:http';
import { CloudError } from '../errors.js';

/** @brief Maintain bounded inbox refresh subscriptions without sending notification payloads. */
export class NotificationStreams {
  private readonly subscribers = new Map<string, Set<() => void>>();
  private total = 0;

  /** @brief Attach a bounded SSE listener and periodically recheck access. */
  open(userId: string, response: ServerResponse, authorized: () => Promise<boolean>) {
    const listeners = this.subscribers.get(userId) ?? new Set<() => void>();
    // Reserve capacity for other users, uploads and normal requests.
    if (listeners.size >= 8 || this.total >= 80)
      throw new CloudError('Слишком много подключений', 429);
    if (response.destroyed) return;
    let active = true;
    let checking = false;
    let changed = false;
    const send = async () => {
      if (!active || checking) return;
      checking = true;
      try {
        const valid = await authorized();
        if (!active) return;
        if (!valid || !response.write(changed ? 'data: changed\n\n' : ': keepalive\n\n'))
          response.end();
        changed = false;
      } catch {
        response.destroy();
      } finally {
        checking = false;
      }
    };
    const wake = () => {
      changed = true;
      void send();
    };
    const heartbeat = setInterval(send, 20_000).unref();
    listeners.add(wake);
    this.subscribers.set(userId, listeners);
    this.total++;
    response.once('close', () => {
      active = false;
      clearInterval(heartbeat);
      listeners.delete(wake);
      if (!listeners.size) this.subscribers.delete(userId);
      this.total--;
    });
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.write(': ready\n\n');
  }

  /** @brief Wake connected recipients so they can reload their inboxes. */
  notify(recipients: Set<string>) {
    for (const id of recipients) for (const wake of this.subscribers.get(id) ?? []) wake();
  }
}
