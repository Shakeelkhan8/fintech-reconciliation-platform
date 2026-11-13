import { BullModule } from '@nestjs/bullmq';

export const DESK_QUEUE = 'desk';

export type DeskJobData = { kind: 'sweep' } | { kind: 'propose'; tenantId: string; exceptionId: string };

/** One proposal job per exception; re-adding it while it exists is a no-op. */
export const deskJobId = (exceptionId: string): string => `desk-${exceptionId}`;

export const SWEEP_SCHEDULER_ID = 'desk-sweep';
export const SWEEP_EVERY_MS = 60_000;

/** The model behind the desk, or null for the rules only. */
export const DESK_MODEL = Symbol('DESK_MODEL');

export const deskQueue = () =>
  BullModule.registerQueue({
    name: DESK_QUEUE,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 24 * 3600 },
      // Kept a day as the dead-letter record; after that the sweep can try the exception again.
      removeOnFail: { age: 24 * 3600 },
    },
  });
