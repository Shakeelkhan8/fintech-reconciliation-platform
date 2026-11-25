import { Inject, Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { access } from 'node:fs/promises';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { formatMinor } from '../core/money.js';
import { PrismaService } from '../core/prisma.service.js';
import { MatchWriter } from '../matching/match-writer.js';
import { FileFormatError, type CanonicalRow, type RowError } from './formats/types.js';
import { PARSERS } from './ingestion.queue.js';
import { storedFilePath } from './ingestion.paths.js';

const CHUNK_SIZE = 500;

interface StoredRow {
  id: string;
  natural_key: string;
  row_sha256: string;
  reference: string | null;
  gross_minor: bigint;
  fee_minor: bigint;
  net_minor: bigint;
  value_date: string;
}

interface FileRef {
  id: string;
  tenantId: string;
  source: string;
}

/**
 * Parses a stored file into external_transactions. Safe to re-run after a retry or a
 * crash: inserts skip existing keys and the counts are recomputed from the DB.
 */
@Injectable()
export class IngestionRunner {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly writer: MatchWriter,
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
      for await (const result of parser(path)) {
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

    const conflicts = new Map<number, { first: StoredRow; received: CanonicalRow }>();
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

          // Same key with different content: keep the first version, report the row, and open an
          // exception so a person sees it in the queue.
          const stored = await tx.$queryRaw<StoredRow[]>`
            SELECT id, natural_key, row_sha256, reference, gross_minor, fee_minor, net_minor,
                   to_char(value_date, 'YYYY-MM-DD') AS value_date
            FROM external_transactions
            WHERE tenant_id = ${file.tenantId}::uuid
              AND source = ${file.source}::ingestion_source
              AND natural_key = ANY(${rows.map((r) => r.naturalKey)}::text[])`;
          const byKey = new Map(stored.map((s) => [s.natural_key, s]));
          for (const r of rows) {
            const first = byKey.get(r.naturalKey)!;
            if (first.row_sha256 !== r.rowSha256) {
              errors.push({
                rowNumber: r.rowNumber,
                reason: 'conflicting_duplicate',
                details: `natural key ${r.naturalKey} is already stored with different content`,
                raw: r.raw,
              });
              conflicts.set(r.rowNumber, { first, received: r });
            }
          }
        }

        if (errors.length > 0) {
          // Only rows this transaction reported open an exception, so a retried chunk can't open
          // one again after it was resolved.
          const reported = await tx.$queryRaw<{ row_number: number }[]>`
            INSERT INTO ingestion_row_errors (tenant_id, file_id, row_number, reason, details, raw)
            SELECT ${file.tenantId}::uuid, ${file.id}::uuid, t.*
            FROM unnest(
              ${errors.map((e) => e.rowNumber)}::int[],
              ${errors.map((e) => e.reason)}::text[],
              ${errors.map((e) => e.details)}::text[],
              ${errors.map((e) => JSON.stringify(e.raw))}::jsonb[]
            ) AS t(row_number, reason, details, raw)
            ON CONFLICT (file_id, row_number) DO NOTHING
            RETURNING row_number`;
          for (const { row_number } of reported) {
            const conflict = conflicts.get(row_number);
            if (!conflict) continue;
            const { first, received } = conflict;
            await this.writer.recordException(
              tx,
              { id: file.tenantId },
              first.id,
              'conflicting_duplicate',
              null,
              {
                natural_key: received.naturalKey,
                file_id: file.id,
                row_number,
                stored: {
                  reference: first.reference,
                  gross: formatMinor(first.gross_minor),
                  fee: formatMinor(first.fee_minor),
                  net: formatMinor(first.net_minor),
                  value_date: first.value_date,
                },
                received: {
                  reference: received.reference,
                  gross: formatMinor(received.grossMinor),
                  fee: formatMinor(received.feeMinor),
                  net: formatMinor(received.netMinor),
                  value_date: received.valueDate,
                },
              },
            );
          }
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
