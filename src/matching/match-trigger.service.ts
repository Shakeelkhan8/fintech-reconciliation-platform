import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { MATCHING_QUEUE, matchJobId, type MatchJobData } from './matching.queue.js';

/** Asks the worker to match a tenant's due rows. Safe to call any number of times. */
@Injectable()
export class MatchTrigger {
  constructor(@InjectQueue(MATCHING_QUEUE) private readonly queue: Queue<MatchJobData>) {}

  async trigger(tenantId: string): Promise<void> {
    // At most one waiting and one active run per tenant. A trigger while a run is active queues
    // one follow-up run: that run may already have passed the rows this trigger is about.
    await this.queue.add(
      'tenant',
      { kind: 'tenant', tenantId },
      { deduplication: { id: matchJobId(tenantId), keepLastIfActive: true } },
    );
  }
}
