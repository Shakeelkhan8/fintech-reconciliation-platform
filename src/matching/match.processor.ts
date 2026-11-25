import { Logger, type OnModuleInit } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { inJobContext } from '../core/logging.js';
import { PrismaService } from '../core/prisma.service.js';
import { jobTraceId } from '../core/tracing.js';
import { MatchTrigger } from './match-trigger.service.js';
import { MAX_ROWS_PER_RUN, MatchRunner } from './match.runner.js';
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

  // Every minute the sweep re-triggers tenants with due lines, so a lost enqueue only delays matching.
  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SWEEP_SCHEDULER_ID,
      { every: SWEEP_EVERY_MS },
      { name: 'sweep', data: { kind: 'sweep' } },
    );
  }

  async process(job: Job<MatchJobData>): Promise<void> {
    const { data } = job;
    await inJobContext(job, async () => {
      if (data.kind === 'sweep') {
        const tenants = await this.prisma.$queryRaw<{ tenant_id: string }[]>`
          SELECT DISTINCT tenant_id FROM external_transactions
          WHERE status = 'unmatched' AND next_attempt_at <= now()`;
        for (const t of tenants) await this.trigger.trigger(t.tenant_id);
        return;
      }

      const counts = await this.runner.runTenant(data.tenantId);
      if (Object.values(counts).some((n) => n > 0)) {
        this.logger.log({ msg: 'match run', tenant_id: data.tenantId, trace_id: jobTraceId(job), ...counts });
      }
      // Stopped at the limit with rows likely left: continue now, not at the next sweep.
      const handled = Object.values(counts).reduce((a, b) => a + b, 0);
      if (handled >= MAX_ROWS_PER_RUN) await this.trigger.trigger(data.tenantId);
    });
  }
}
