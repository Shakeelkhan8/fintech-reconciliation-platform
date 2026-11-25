import { Inject, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { link, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { sha256File } from '../core/hash.js';
import { PrismaService } from '../core/prisma.service.js';
import type { IngestionSource, IngestionStatus } from '../generated/prisma/enums.js';
import { backlogPriority, INGESTION_QUEUE, ingestJobId, type IngestJobData } from './ingestion.queue.js';
import { storedFilePath } from './ingestion.paths.js';

export interface RegisterResult {
  id: string;
  status: IngestionStatus;
  duplicate: boolean;
}

@Injectable()
export class IngestionService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @InjectQueue(INGESTION_QUEUE) private readonly queue: Queue<IngestJobData>,
  ) {}

  // Fail startup if the queue is unusable (e.g. ioredis missing) instead of running half-broken.
  async onModuleInit(): Promise<void> {
    await this.queue.waitUntilReady();
  }

  /** The same bytes again return the existing ingestion; the unique key settles concurrent uploads. */
  async register(
    tenantId: string,
    source: IngestionSource,
    upload: { path: string; originalname: string; size: number },
  ): Promise<RegisterResult> {
    const fileSha256 = await sha256File(upload.path);
    await this.storeOnce(upload.path, storedFilePath(this.config.UPLOAD_DIR, tenantId, fileSha256));

    const result = await this.prisma.forTenant(tenantId, async (tx): Promise<RegisterResult> => {
      const inserted = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO ingestion_files (tenant_id, source, file_sha256, original_filename, size_bytes)
        VALUES (${tenantId}::uuid, ${source}::ingestion_source, ${fileSha256},
                ${upload.originalname.slice(0, 255)}, ${upload.size})
        ON CONFLICT (tenant_id, source, file_sha256) DO NOTHING
        RETURNING id`;
      if (inserted.length === 1) return { id: inserted[0].id, status: 'received', duplicate: false };

      const existing = await tx.ingestionFile.findUniqueOrThrow({
        where: { tenantId_source_fileSha256: { tenantId, source, fileSha256 } },
        select: { id: true, status: true },
      });
      return { id: existing.id, status: existing.status, duplicate: true };
    });

    // Also re-enqueues a duplicate still waiting, in case the first enqueue was lost; the job id makes it a no-op otherwise.
    if (result.status === 'received') await this.enqueue(tenantId, result.id);
    return result;
  }

  async get(tenantId: string, id: string) {
    const file = await this.prisma.forTenant(tenantId, (tx) =>
      tx.ingestionFile.findFirst({
        where: { id, tenantId },
        select: {
          id: true,
          source: true,
          originalFilename: true,
          sizeBytes: true,
          status: true,
          rowsTotal: true,
          rowsInserted: true,
          rowsDuplicate: true,
          rowsRejected: true,
          rowsSkipped: true,
          error: true,
          createdAt: true,
          rowErrors: {
            select: { rowNumber: true, reason: true, details: true },
            orderBy: { rowNumber: 'asc' },
            take: 100,
          },
        },
      }),
    );
    if (!file) throw new NotFoundException();
    return file;
  }

  private async enqueue(tenantId: string, fileId: string): Promise<void> {
    const [{ queued }] = await this.prisma.forTenant(
      tenantId,
      (tx) =>
        tx.$queryRaw<{ queued: number }[]>`
        SELECT count(*)::int AS queued FROM ingestion_files
        WHERE tenant_id = ${tenantId}::uuid AND status IN ('received', 'parsing')`,
    );
    await this.queue.add(
      'ingest',
      { fileId },
      { jobId: ingestJobId(fileId), priority: backlogPriority(queued) },
    );
  }

  /** link() fails with EEXIST instead of overwriting, so concurrent uploads can't race. */
  private async storeOnce(tmpPath: string, finalPath: string): Promise<void> {
    await mkdir(dirname(finalPath), { recursive: true });
    try {
      await link(tmpPath, finalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}
