import { Logger, type OnModuleInit } from '@nestjs/common';
import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { inJobContext } from '../core/logging.js';
import { PrismaService } from '../core/prisma.service.js';
import { jobTraceId } from '../core/tracing.js';
import { MatchTrigger } from '../matching/match-trigger.service.js';
import {
  backlogPriority,
  INGESTION_QUEUE,
  ingestJobId,
  STUCK_AFTER_MINUTES,
  SWEEP_EVERY_MS,
  SWEEP_SCHEDULER_ID,
  type IngestJobData,
} from './ingestion.queue.js';
import { IngestionRunner } from './ingestion.runner.js';

@Processor(INGESTION_QUEUE, { concurrency: 2 })
export class IngestionProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(IngestionProcessor.name);

  constructor(
    private readonly runner: IngestionRunner,
    private readonly prisma: PrismaService,
    private readonly matchTrigger: MatchTrigger,
    @InjectQueue(INGESTION_QUEUE) private readonly queue: Queue<IngestJobData>,
  ) {
    super();
  }

  // An upload whose enqueue was lost (crash after the insert, Redis data loss) would otherwise
  // stay received forever.
  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SWEEP_SCHEDULER_ID,
      { every: SWEEP_EVERY_MS },
      { name: 'sweep', data: { kind: 'sweep' } },
    );
  }

  /** Also triggers matching on a no-op re-run, in case the first trigger was lost. */
  async process(job: Job<IngestJobData>): Promise<void> {
    const { data } = job;
    await inJobContext(job, async () => {
      if (data.kind === 'sweep') return this.requeueStuck();
      const { tenantId } = await this.runner.run(data.fileId);
      await this.matchTrigger.trigger(tenantId);
    });
  }

  /**
   * Re-enqueues files left received or parsing. The job id makes this a no-op while the file's
   * job still exists (waiting, active or retrying), and a re-run of a file is safe anyway.
   */
  private async requeueStuck(): Promise<void> {
    // Each tenant's stuck files in order, so a tenant with many doesn't go ahead of the others.
    const stuck = await this.prisma.$queryRaw<{ id: string; rank: number }[]>`
      SELECT id, (row_number() OVER (PARTITION BY tenant_id ORDER BY updated_at))::int AS rank
      FROM ingestion_files
      WHERE status IN ('received', 'parsing')
        AND updated_at < now() - make_interval(mins => ${STUCK_AFTER_MINUTES}::int)
      ORDER BY updated_at
      LIMIT 1000`;
    if (stuck.length === 0) return;
    await this.queue.addBulk(
      stuck.map(({ id, rank }) => ({
        name: 'ingest',
        data: { fileId: id },
        opts: { jobId: ingestJobId(id), priority: backlogPriority(rank) },
      })),
    );
    this.logger.warn({ msg: 're-enqueued stuck ingestion files', count: stuck.length });
  }

  /** Marks the file failed only when BullMQ will not retry it again. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<IngestJobData> | undefined, err: Error): Promise<void> {
    if (!job) return;
    const fields = { job_id: job.id, queue: job.queueName, trace_id: jobTraceId(job) };
    if (job.data.kind === 'sweep') {
      this.logger.error({ msg: 'ingestion sweep failed', ...fields, error: err.message });
      return;
    }
    const { fileId } = job.data;
    const final = err.name === 'UnrecoverableError' || job.attemptsMade >= (job.opts.attempts ?? 1);
    this.logger.error({
      msg: 'ingestion job failed',
      ...fields,
      file_id: fileId,
      attempt: job.attemptsMade,
      final,
      error: err.message,
    });
    if (!final) return;
    try {
      await this.prisma.ingestionFile.updateMany({
        where: { id: fileId, status: { not: 'parsed' } },
        data: { status: 'failed', error: err.message.slice(0, 1000), updatedAt: new Date() },
      });
    } catch (updateErr) {
      this.logger.error({
        msg: 'could not mark file failed',
        ...fields,
        file_id: fileId,
        error: String(updateErr),
      });
    }
  }
}
