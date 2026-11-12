import { Inject, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { link, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { sha256File } from '../core/hash.js';
import { PrismaService } from '../core/prisma.service.js';
import type { IngestionSource, IngestionStatus } from '../generated/prisma/enums.js';
import { INGESTION_QUEUE, ingestJobId, type IngestJobData } from './ingestion.queue.js';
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

  /**
   * Fail startup if the queue cannot be used. Without this, a missing Redis client (BullMQ 6
   * makes ioredis an optional peer) still logged "successfully started".
   */
  async onModuleInit(): Promise<void> {
    await this.queue.waitUntilReady();
  }

  /**
   * Idempotent on (tenant, source, file sha256): the same bytes uploaded again return the
   * existing ingestion and enqueue nothing new. The DB unique constraint decides, so two
   * concurrent uploads of one file still produce exactly one ingestion.
   */
  async register(
    tenantId: string,
    source: IngestionSource,
    upload: { path: string; originalname: string; size: number },
  ): Promise<RegisterResult> {
    const fileSha256 = await sha256File(upload.path);
    await this.storeOnce(upload.path, storedFilePath(this.config.UPLOAD_DIR, tenantId, fileSha256));

    const inserted = await this.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO ingestion_files (tenant_id, source, file_sha256, original_filename, size_bytes)
      VALUES (${tenantId}::uuid, ${source}::ingestion_source, ${fileSha256},
              ${upload.originalname.slice(0, 255)}, ${upload.size})
      ON CONFLICT (tenant_id, source, file_sha256) DO NOTHING
      RETURNING id`;

    if (inserted.length === 1) {
      await this.enqueue(inserted[0].id);
      return { id: inserted[0].id, status: 'received', duplicate: false };
    }

    const existing = await this.prisma.ingestionFile.findUniqueOrThrow({
      where: { tenantId_source_fileSha256: { tenantId, source, fileSha256 } },
      select: { id: true, status: true },
    });
    // Heals an enqueue lost between the INSERT commit and queue.add (process crash, Redis
    // down). The job id makes this a no-op when the job already exists.
    if (existing.status === 'received') await this.enqueue(existing.id);
    return { id: existing.id, status: existing.status, duplicate: true };
  }

  async get(tenantId: string, id: string) {
    const file = await this.prisma.ingestionFile.findFirst({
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
    });
    if (!file) throw new NotFoundException();
    return file;
  }

  private async enqueue(fileId: string): Promise<void> {
    await this.queue.add('ingest', { fileId }, { jobId: ingestJobId(fileId) });
  }

  /**
   * Atomic create-if-absent: link() fails with EEXIST instead of replacing, so concurrent
   * uploads of the same bytes cannot race (a check-then-rename did, and returned 500 on
   * Windows). The path is content-addressed, so an existing file already has these bytes.
   * The caller deletes the temp file.
   */
  private async storeOnce(tmpPath: string, finalPath: string): Promise<void> {
    await mkdir(dirname(finalPath), { recursive: true });
    try {
      await link(tmpPath, finalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}
