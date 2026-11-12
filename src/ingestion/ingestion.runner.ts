import { Inject, Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { PrismaService } from '../core/prisma.service.js';
import { FileFormatError, type CanonicalRow, type RowError } from './formats/types.js';
import { PARSERS } from './ingestion.queue.js';
import { storedFilePath } from './ingestion.paths.js';

const CHUNK_SIZE = 500;

interface FileRef {
  id: string;
  tenantId: string;
  source: string;
}

/**
 * Parses one stored file into external_transactions.
 *
 * Safe under at-least-once delivery: a retry, a concurrent duplicate job or a crash
 * halfway re-runs the same inserts, which conflict on (tenant_id, source, natural_key)
 * and are skipped. Counts are derived from the DB at the end, never accumulated, so a
 * re-run reports the same numbers.
 */
@Injectable()
export class IngestionRunner {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Returns the file's tenant so the caller can trigger matching. */
  async run(fileId: string): Promise<{ tenantId: string }> {
    const file = await this.prisma.ingestionFile.findUnique({
      where: { id: fileId },
      select: { id: true, tenantId: true, source: true, fileSha256: true, status: true },
    });
    if (!file) throw new UnrecoverableError(`ingestion file ${fileId} not found`);
    if (file.status === 'parsed') return { tenantId: file.tenantId };

    const parser = PARSERS[file.source];
    if (!parser) throw new UnrecoverableError(`no parser for source ${file.source}`);

    const path = storedFilePath(this.config.UPLOAD_DIR, file.tenantId, file.fileSha256);
    try {
      await access(path);
    } catch {
      throw new UnrecoverableError(`stored file missing for ingestion ${fileId}`);
    }

    await this.prisma.ingestionFile.update({
      where: { id: file.id },
      data: { status: 'parsing', updatedAt: new Date() },
    });

    let total = 0;
    let skipped = 0;
    const rows: CanonicalRow[] = [];
    const errors: RowError[] = [];
    try {
      for await (const result of parser(createReadStream(path))) {
        if (result.kind === 'skip') {
          skipped++;
          continue;
        }
        total++;
        if (result.kind === 'row') rows.push(result.row);
        else errors.push(result.error);
        if (rows.length + errors.length >= CHUNK_SIZE) {
          await this.flush(file, rows.splice(0), errors.splice(0));
        }
      }
      await this.flush(file, rows.splice(0), errors.splice(0));
    } catch (err) {
      if (err instanceof FileFormatError) throw new UnrecoverableError(err.message);
      throw err;
    }

    await this.finalize(file, total, skipped);
    return { tenantId: file.tenantId };
  }

  /** One DB transaction per chunk: rows and their row errors commit together. */
  private async flush(file: FileRef, rows: CanonicalRow[], errors: RowError[]): Promise<void> {
    if (rows.length === 0 && errors.length === 0) return;

    await this.prisma.$transaction(
      async (tx) => {
        if (rows.length > 0) {
          await tx.$executeRaw`
            INSERT INTO external_transactions
              (tenant_id, file_id, source, natural_key, row_sha256, reference, counterparty,
               gross_minor, fee_minor, net_minor, currency, value_date, raw)
            SELECT ${file.tenantId}::uuid, ${file.id}::uuid, ${file.source}::ingestion_source, t.*
            FROM unnest(
              ${rows.map((r) => r.naturalKey)}::text[],
              ${rows.map((r) => r.rowSha256)}::text[],
              ${rows.map((r) => r.reference)}::text[],
              ${rows.map((r) => r.counterparty)}::text[],
              ${rows.map((r) => r.grossMinor.toString())}::bigint[],
              ${rows.map((r) => r.feeMinor.toString())}::bigint[],
              ${rows.map((r) => r.netMinor.toString())}::bigint[],
              ${rows.map((r) => r.currency)}::text[],
              ${rows.map((r) => r.valueDate)}::date[],
              ${rows.map((r) => JSON.stringify(r.raw))}::jsonb[]
            ) AS t(natural_key, row_sha256, reference, counterparty, gross_minor, fee_minor,
                   net_minor, currency, value_date, raw)
            ON CONFLICT (tenant_id, source, natural_key) DO NOTHING`;

          // A row whose key is already stored with different content is never applied:
          // the first version stays and this row is reported (docs/DESIGN.md §4).
          const stored = await tx.$queryRaw<{ natural_key: string; row_sha256: string }[]>`
            SELECT natural_key, row_sha256 FROM external_transactions
            WHERE tenant_id = ${file.tenantId}::uuid
              AND source = ${file.source}::ingestion_source
              AND natural_key = ANY(${rows.map((r) => r.naturalKey)}::text[])`;
          const storedSha = new Map(stored.map((s) => [s.natural_key, s.row_sha256]));
          for (const r of rows) {
            if (storedSha.get(r.naturalKey) !== r.rowSha256) {
              errors.push({
                rowNumber: r.rowNumber,
                reason: 'conflicting_duplicate',
                details: `natural key ${r.naturalKey} is already stored with different content`,
                raw: r.raw,
              });
            }
          }
        }

        if (errors.length > 0) {
          await tx.$executeRaw`
            INSERT INTO ingestion_row_errors (tenant_id, file_id, row_number, reason, details, raw)
            SELECT ${file.tenantId}::uuid, ${file.id}::uuid, t.*
            FROM unnest(
              ${errors.map((e) => e.rowNumber)}::int[],
              ${errors.map((e) => e.reason)}::text[],
              ${errors.map((e) => e.details)}::text[],
              ${errors.map((e) => JSON.stringify(e.raw))}::jsonb[]
            ) AS t(row_number, reason, details, raw)
            ON CONFLICT (file_id, row_number) DO NOTHING`;
        }
      },
      { timeout: 30_000 },
    );
  }

  private async finalize(file: FileRef, total: number, skipped: number): Promise<void> {
    await this.prisma.$executeRaw`
      WITH counts AS (
        SELECT
          (SELECT count(*) FROM external_transactions
            WHERE tenant_id = ${file.tenantId}::uuid AND file_id = ${file.id}::uuid)::int AS inserted,
          (SELECT count(*) FROM ingestion_row_errors
            WHERE tenant_id = ${file.tenantId}::uuid AND file_id = ${file.id}::uuid)::int AS rejected
      )
      UPDATE ingestion_files SET
        status = 'parsed',
        rows_total = ${total},
        rows_skipped = ${skipped},
        rows_inserted = counts.inserted,
        rows_rejected = counts.rejected,
        rows_duplicate = ${total} - counts.inserted - counts.rejected,
        error = NULL,
        updated_at = now()
      FROM counts
      WHERE id = ${file.id}::uuid`;
  }
}
