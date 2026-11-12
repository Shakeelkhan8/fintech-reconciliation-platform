import { BullModule } from '@nestjs/bullmq';

export const MATCHING_QUEUE = 'matching';

export type MatchJobData = { kind: 'tenant'; tenantId: string } | { kind: 'sweep' };

/**
 * One pending job per tenant: adding while one waits is a no-op. Completed and failed
 * jobs are removed so the id can be reused; the work itself is derived from DB state,
 * so a lost or failed job only delays matching until the next sweep.
 */
export const matchJobId = (tenantId: string): string => `match-${tenantId}`;

export const SWEEP_SCHEDULER_ID = 'match-sweep';
export const SWEEP_EVERY_MS = 60_000;

export const matchingQueue = () =>
  BullModule.registerQueue({
    name: MATCHING_QUEUE,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
