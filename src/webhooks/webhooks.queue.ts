import { BullModule } from '@nestjs/bullmq';

export const WEBHOOKS_QUEUE = 'webhooks';
export const RELAY_SCHEDULER_ID = 'outbox-relay';
export const RELAY_EVERY_MS = 1_000;

export type WebhookJobData = { kind: 'relay' } | { kind: 'deliver'; eventId: string; endpointId: string };

// Re-relaying an event (crash before published_at was saved) adds nothing while the job is kept.
export const deliveryJobId = (eventId: string, endpointId: string) => `deliver-${eventId}-${endpointId}`;

export const webhooksQueue = () =>
  BullModule.registerQueue({
    name: WEBHOOKS_QUEUE,
    defaultJobOptions: {
      attempts: 8,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { age: 24 * 3600 },
      removeOnFail: false,
    },
  });
