import { Logger, type OnModuleInit } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { PrismaService } from '../core/prisma.service.js';
import { MatchTrigger } from './match-trigger.service.js';
import { MatchRunner } from './match.runner.js';
import { MATCHING_QUEUE, SWEEP_EVERY_MS, SWEEP_SCHEDULER_ID, type MatchJobData } from './matching.queue.js';

@Processor(MATCHING_QUEUE, { concurrency: 4 })
export class MatchProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(MatchProcessor.name);

  constructor(
    private readonly runner: MatchRunner,
    private readonly trigger: MatchTrigger,
    private readonly prisma: PrismaService,
    @InjectQueue(MATCHING_QUEUE) private readonly queue: Queue<MatchJobData>,
  ) {
    super();
  }

  /**
   * The sweep makes a lost enqueue harmless (ADR 0002): every minute it re-triggers each
   * tenant with due rows. Upserting the scheduler is idempotent across restarts and replicas.
   */
  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SWEEP_SCHEDULER_ID,
      { every: SWEEP_EVERY_MS },
      { name: 'sweep', data: { kind: 'sweep' } },
    );
  }

  async process(job: Job<MatchJobData>): Promise<void> {
    if (job.data.kind === 'sweep') {
      const tenants = await this.prisma.$queryRaw<{ tenant_id: string }[]>`
        SELECT DISTINCT tenant_id FROM external_transactions
        WHERE status = 'unmatched' AND next_attempt_at <= now()`;
      for (const t of tenants) await this.trigger.trigger(t.tenant_id);
      return;
    }

    const counts = await this.runner.runTenant(job.data.tenantId);
    if (counts.matched + counts.exception + counts.deferred > 0) {
      this.logger.log(
        `match run tenant=${job.data.tenantId} job=${job.id} matched=${counts.matched} exception=${counts.exception} deferred=${counts.deferred}`,
      );
    }
  }
}
