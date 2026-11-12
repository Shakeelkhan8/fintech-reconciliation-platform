import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { PrismaService } from '../core/prisma.service.js';
import { INGESTION_QUEUE, type IngestJobData } from './ingestion.queue.js';
import { IngestionRunner } from './ingestion.runner.js';

@Processor(INGESTION_QUEUE, { concurrency: 2 })
export class IngestionProcessor extends WorkerHost {
  private readonly logger = new Logger(IngestionProcessor.name);

  constructor(
    private readonly runner: IngestionRunner,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  async process(job: Job<IngestJobData>): Promise<void> {
    await this.runner.run(job.data.fileId);
  }

  /** Marks the file failed only when BullMQ will not retry it again. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<IngestJobData> | undefined, err: Error): Promise<void> {
    if (!job) return;
    const final = err.name === 'UnrecoverableError' || job.attemptsMade >= (job.opts.attempts ?? 1);
    this.logger.error(
      { fileId: job.data.fileId, jobId: job.id, attempt: job.attemptsMade, final, err: err.message },
      'ingestion job failed',
    );
    if (!final) return;
    try {
      await this.prisma.ingestionFile.updateMany({
        where: { id: job.data.fileId, status: { not: 'parsed' } },
        data: { status: 'failed', error: err.message.slice(0, 1000), updatedAt: new Date() },
      });
    } catch (updateErr) {
      this.logger.error({ fileId: job.data.fileId, err: String(updateErr) }, 'could not mark file failed');
    }
  }
}
