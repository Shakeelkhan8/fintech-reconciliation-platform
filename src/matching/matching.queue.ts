import { BullModule } from '@nestjs/bullmq';

export const MATCHING_QUEUE = 'matching';

export type MatchJobData = { kind: 'tenant'; tenantId: string } | { kind: 'sweep' };

// The deduplication id of a tenant's match run (see MatchTrigger). The sweep catches anything lost.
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
