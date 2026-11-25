import { BullModule } from '@nestjs/bullmq';
import type { IngestionSource } from '../generated/prisma/enums.js';
import { createReadStream } from 'node:fs';
import { parseCourierA } from './formats/courier-a.js';
import { parseCourierB } from './formats/courier-b.js';
import { parsePspX } from './formats/psp-x.js';
import type { Parser } from './formats/types.js';

export const INGESTION_QUEUE = 'ingestion';

// Jobs queued before the sweep existed have no kind; they are file jobs.
export type IngestJobData = { kind?: 'file'; fileId: string } | { kind: 'sweep' };

export const SWEEP_SCHEDULER_ID = 'ingestion-sweep';
export const SWEEP_EVERY_MS = 5 * 60_000;
/** Untouched for this long and still received or parsing: its job may have been lost. */
export const STUCK_AFTER_MINUTES = 5;

/** BullMQ forbids ':' in custom ids; the id makes enqueueing the same file a no-op. */
export const ingestJobId = (fileId: string): string => `ingest-${fileId}`;

/**
 * Fairness across tenants: a file's priority is how many files its tenant already has queued
 * (1 is first). One tenant's burst of uploads then can't hold another tenant's single file back.
 * Every file job needs one: BullMQ runs jobs without a priority before all prioritized ones.
 */
export const backlogPriority = (queuedForTenant: number): number =>
  Math.min(Math.max(Math.trunc(queuedForTenant), 1), 2_097_152); // BullMQ's highest priority number

export const ingestionQueue = () =>
  BullModule.registerQueue({
    name: INGESTION_QUEUE,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: { age: 24 * 3600 },
      removeOnFail: false, // the failed set is the dead-letter queue
    },
  });

export const PARSERS: Record<IngestionSource, Parser> = {
  courier_a: (path) => parseCourierA(createReadStream(path)),
  courier_b: parseCourierB,
  psp_x: (path) => parsePspX(createReadStream(path)),
};
