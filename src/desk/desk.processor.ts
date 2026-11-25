import { Logger, type OnModuleInit } from '@nestjs/common';
import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { inJobContext } from '../core/logging.js';
import { PrismaService } from '../core/prisma.service.js';
import { jobTraceId } from '../core/tracing.js';
import { DESK_QUEUE, deskJobId, SWEEP_EVERY_MS, SWEEP_SCHEDULER_ID, type DeskJobData } from './desk.queue.js';
import { ProposalMaker } from './proposal-maker.js';

// Low concurrency: each job may call a paid model.
@Processor(DESK_QUEUE, { concurrency: 2 })
export class DeskProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(DeskProcessor.name);

  constructor(
    private readonly maker: ProposalMaker,
    private readonly prisma: PrismaService,
    @InjectQueue(DESK_QUEUE) private readonly queue: Queue<DeskJobData>,
  ) {
    super();
  }

  // Every minute, open exceptions without a proposal get one queued. No hook in the matcher's
  // transaction, and a lost job only delays a proposal by a minute.
  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SWEEP_SCHEDULER_ID,
      { every: SWEEP_EVERY_MS },
      { name: 'sweep', data: { kind: 'sweep' } },
    );
  }

  async process(job: Job<DeskJobData>): Promise<void> {
    const { data } = job;
    await inJobContext(job, async () => {
      if (data.kind === 'sweep') return this.queueMissing();
      await this.maker.propose(data.tenantId, data.exceptionId);
    });
  }

  /** Returns the exceptions it queued. */
  async queueMissing(): Promise<string[]> {
    const missing = await this.prisma.$queryRaw<{ tenant_id: string; id: string }[]>`
      SELECT x.tenant_id, x.id FROM exceptions x
      WHERE x.status <> 'resolved'
        AND x.type <> 'conflicting_duplicate' -- no desk action applies; a person decides
        AND NOT EXISTS (
          SELECT 1 FROM desk_proposals p WHERE p.tenant_id = x.tenant_id AND p.exception_id = x.id)
      ORDER BY x.created_at
      LIMIT 500`;
    if (missing.length > 0) {
      await this.queue.addBulk(
        missing.map((x) => ({
          name: 'propose',
          data: { kind: 'propose' as const, tenantId: x.tenant_id, exceptionId: x.id },
          opts: { jobId: deskJobId(x.id) },
        })),
      );
    }
    return missing.map((x) => x.id);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<DeskJobData> | undefined, err: Error): void {
    if (!job) return;
    this.logger.error({
      msg: 'desk job failed',
      job_id: job.id,
      trace_id: jobTraceId(job),
      attempt: job.attemptsMade,
      ...(job.data.kind === 'propose' && { exception_id: job.data.exceptionId }),
      error: err.message,
    });
  }
}
