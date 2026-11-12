import { BullModule } from '@nestjs/bullmq';
import type { IngestionSource } from '../generated/prisma/enums.js';
import { parseCourierA } from './formats/courier-a.js';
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

/** Sources this build can parse. The others exist in the schema but are not built yet. */
export const PARSERS: Partial<Record<IngestionSource, Parser>> = {
  courier_a: parseCourierA,
};
