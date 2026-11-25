import { Inject, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { UnrecoverableError, type Job, type Queue } from 'bullmq';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { inJobContext } from '../core/logging.js';
import { PrismaService } from '../core/prisma.service.js';
import { jobTraceId } from '../core/tracing.js';
import { DeliveryError, postJson, sign } from './delivery.js';
import { endpointSecretContext, SecretBox } from './secret-box.js';
import {
  deliveryJobId,
  RELAY_EVERY_MS,
  RELAY_SCHEDULER_ID,
  WEBHOOKS_QUEUE,
  type WebhookJobData,
} from './webhooks.queue.js';

const RELAY_BATCH = 100;
const DELIVERY_TIMEOUT_MS = 5_000;

@Processor(WEBHOOKS_QUEUE, { concurrency: 5 })
export class WebhooksProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(WebhooksProcessor.name);
  private readonly box: SecretBox;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @InjectQueue(WEBHOOKS_QUEUE) private readonly queue: Queue<WebhookJobData>,
  ) {
    super();
    this.box = new SecretBox(config.WEBHOOK_SECRET_KEY);
  }

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      RELAY_SCHEDULER_ID,
      { every: RELAY_EVERY_MS },
      { name: 'relay', data: { kind: 'relay' } },
    );
  }

  async process(job: Job<WebhookJobData>): Promise<void> {
    const { data } = job;
    await inJobContext(job, async () => {
      if (data.kind === 'relay') {
        while ((await this.relayBatch()) === RELAY_BATCH);
        return;
      }
      await this.deliver(data.eventId, data.endpointId);
    });
  }

  /** Turns unpublished events into one delivery job per subscribed endpoint. Returns the batch size. */
  private async relayBatch(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const events = await tx.$queryRaw<
        { id: bigint; event_id: string; tenant_id: string; type: string; trace_context: string | null }[]
      >`
        SELECT id, event_id, tenant_id, type, trace_context FROM outbox_events
        WHERE published_at IS NULL
        ORDER BY id
        LIMIT ${RELAY_BATCH}
        FOR UPDATE SKIP LOCKED`;
      if (events.length === 0) return 0;

      const endpoints = await tx.webhookEndpoint.findMany({
        where: { tenantId: { in: [...new Set(events.map((e) => e.tenant_id))] }, active: true },
        select: { id: true, tenantId: true, eventTypes: true },
      });
      const jobs = events.flatMap((event) =>
        endpoints
          .filter((ep) => ep.tenantId === event.tenant_id)
          .filter((ep) => ep.eventTypes.length === 0 || ep.eventTypes.includes(event.type))
          .map((ep) => ({
            name: 'deliver',
            data: { kind: 'deliver' as const, eventId: event.event_id, endpointId: ep.id },
            opts: {
              jobId: deliveryJobId(event.event_id, ep.id),
              // Join the trace of the change, not of this timer-driven relay run.
              telemetry: event.trace_context ? { metadata: event.trace_context } : { omitContext: true },
            },
          })),
      );
      if (jobs.length > 0) await this.queue.addBulk(jobs);

      await tx.$executeRaw`
        UPDATE outbox_events SET published_at = now()
        WHERE id = ANY(${events.map((e) => e.id.toString())}::bigint[])`;
      return events.length;
    });
  }

  private async deliver(eventId: string, endpointId: string): Promise<void> {
    const [endpoint, event] = await Promise.all([
      this.prisma.webhookEndpoint.findUnique({ where: { id: endpointId } }),
      this.prisma.outboxEvent.findUnique({ where: { eventId } }),
    ]);
    // A removed endpoint gets nothing more; tenants never receive each other's events.
    if (!endpoint?.active || !event || endpoint.tenantId !== event.tenantId) return;

    const body = JSON.stringify({
      id: event.eventId,
      type: event.type,
      created_at: event.createdAt.toISOString(),
      data: event.payload,
    });
    let secret: string;
    try {
      secret = this.box.open(endpoint.secretEncrypted, endpointSecretContext(endpoint.tenantId, endpoint.id));
    } catch (err) {
      // A wrong key, a value copied from another endpoint, or tampering: retrying can't help.
      throw new UnrecoverableError(
        `webhook endpoint ${endpoint.id}: secret cannot be decrypted (${(err as Error).message})`,
      );
    }
    const timestamp = Math.floor(Date.now() / 1000);
    const headers = {
      'webhook-id': event.eventId,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': sign(secret, event.eventId, timestamp, body),
    };

    let status: number;
    try {
      status = await postJson(endpoint.url, body, headers, {
        allowPrivate: this.config.WEBHOOK_ALLOW_PRIVATE_URLS,
        timeoutMs: DELIVERY_TIMEOUT_MS,
      });
    } catch (err) {
      if (err instanceof DeliveryError && err.message.includes('private address')) {
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }
    if (status < 200 || status >= 300) throw new Error(`endpoint answered ${status}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<WebhookJobData> | undefined, err: Error): void {
    if (!job || job.data.kind !== 'deliver') return;
    const final = err.name === 'UnrecoverableError' || job.attemptsMade >= (job.opts.attempts ?? 1);
    this.logger.warn({
      msg: 'webhook delivery failed',
      job_id: job.id,
      queue: job.queueName,
      trace_id: jobTraceId(job),
      event_id: job.data.eventId,
      endpoint_id: job.data.endpointId,
      attempt: job.attemptsMade,
      final,
      error: err.message,
    });
  }
}
