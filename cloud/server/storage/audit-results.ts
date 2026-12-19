/** @file Recover confirmed command outcomes without sending the original commands again. */
import { log } from '../../../hub/shared/node/service-log.js';
import { join } from 'node:path';
import { DurableQueue } from '../../../hub/shared/durable-queue.js';
import type { CloudHomes } from '../users.js';

export type AuditOutcome = 'confirmed' | 'accepted' | 'partial' | 'rejected' | 'unknown';

export class CloudAuditResults {
  private readonly queue: DurableQueue<{ id: string; outcome: AuditOutcome }>;

  constructor(
    directory: string,
    private readonly homes: Pick<CloudHomes, 'finishAudit'>,
  ) {
    this.queue = new DurableQueue(join(directory, 'pending-audit'));
  }

  async record(id: string, outcome: AuditOutcome): Promise<void> {
    try {
      await this.queue.append({ id, outcome });
    } catch {
      // A local storage failure must not discard an outcome that PostgreSQL can still save.
      await this.homes.finishAudit(id, outcome);
      log.warn('DATABASE', 'FCPLCn: локальная очередь журнала облака недоступна.');
      return;
    }
    await this.flush();
  }

  flush(): Promise<void> {
    return this.queue.drain(({ id, outcome }) => this.homes.finishAudit(id, outcome));
  }
}
