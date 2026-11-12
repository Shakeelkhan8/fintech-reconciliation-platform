import { BullModule } from '@nestjs/bullmq';
import type { IngestionSource } from '../generated/prisma/enums.js';
import { createReadStream } from 'node:fs';
import { parseCourierA } from './formats/courier-a.js';
import { parseCourierB } from './formats/courier-b.js';
import { parsePspX } from './formats/psp-x.js';
import type { Parser } from './formats/types.js';

export const INGESTION_QUEUE = 'ingestion';

export interface IngestJobData {
  fileId: string;
}

/** BullMQ forbids ':' in custom ids; the id makes enqueueing the same file a no-op. */
export const ingestJobId = (fileId: string): string => `ingest-${fileId}`;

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
