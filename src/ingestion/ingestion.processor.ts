import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { PrismaService } from '../core/prisma.service.js';
import { jobTraceId } from '../core/tracing.js';
import { MatchTrigger } from '../matching/match-trigger.service.js';
import { INGESTION_QUEUE, type IngestJobData } from './ingestion.queue.js';
import { IngestionRunner } from './ingestion.runner.js';

@Processor(INGESTION_QUEUE, { concurrency: 2 })
export class IngestionProcessor extends WorkerHost {
  private readonly logger = new Logger(IngestionProcessor.name);

  constructor(
    private readonly runner: IngestionRunner,
    private readonly prisma: PrismaService,
    private readonly matchTrigger: MatchTrigger,
  ) {
    super();
  }

  /** Also triggers matching on a no-op re-run, in case the first trigger was lost. */
  async process(job: Job<IngestJobData>): Promise<void> {
    const { tenantId } = await this.runner.run(job.data.fileId);
    await this.matchTrigger.trigger(tenantId);
  }

  /** Marks the file failed only when BullMQ will not retry it again. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<IngestJobData> | undefined, err: Error): Promise<void> {
    if (!job) return;
    const final = err.name === 'UnrecoverableError' || job.attemptsMade >= (job.opts.attempts ?? 1);
    // Plain text: Nest's console logger dropped structured objects in the container.
    this.logger.error(
      `ingestion job failed file=${job.data.fileId} job=${job.id} attempt=${job.attemptsMade} final=${final} trace=${jobTraceId(job)}: ${err.message}`,
    );
    if (!final) return;
    try {
      await this.prisma.ingestionFile.updateMany({
        where: { id: job.data.fileId, status: { not: 'parsed' } },
        data: { status: 'failed', error: err.message.slice(0, 1000), updatedAt: new Date() },
      });
    } catch (updateErr) {
      this.logger.error(
        `could not mark file failed file=${job.data.fileId} trace=${jobTraceId(job)}: ${String(updateErr)}`,
      );
    }
  }
}
