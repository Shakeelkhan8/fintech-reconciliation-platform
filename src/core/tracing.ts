import { context, propagation, SpanKind, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  ParentBasedSampler,
  SamplingDecision,
  TracerProvider,
  type Sampler,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import type { Job } from 'bullmq';

let provider: TracerProvider | undefined;

// A trace starts only at an incoming request; jobs, queries and deliveries it causes join it.
// Timers (outbox relay every second, matcher sweep, BullMQ polling) would otherwise start
// tens of thousands of empty traces a day.
const requestsOnly: Sampler = {
  shouldSample: (_ctx, _traceId, _name, kind) => ({
    decision: kind === SpanKind.SERVER ? SamplingDecision.RECORD_AND_SAMPLED : SamplingDecision.NOT_RECORD,
  }),
  toString: () => 'RequestsOnly',
};

/**
 * Must run before the app imports http, express or pg, so the instrumentations can patch them.
 * BullMQ is traced through its own telemetry option (see CoreModule), not by patching.
 */
export function startTracing(serviceName: string, spanProcessor: SpanProcessor): void {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': serviceName }),
    sampler: new ParentBasedSampler({ root: requestsOnly }),
    spanProcessors: [spanProcessor],
  });
  trace.setGlobalTracerProvider(provider);
  registerInstrumentations({
    instrumentations: [
      // The only outgoing calls are customer webhooks: don't send them our trace ids. The
      // delivery job's span already records the attempt.
      new HttpInstrumentation({ disableOutgoingRequestInstrumentation: true }),
      new ExpressInstrumentation(),
      // SQL text only, never parameter values; and no pool spans outside a request or job.
      new PgInstrumentation({ enhancedDatabaseReporting: false, requireParentSpan: true }),
    ],
  });
}

/** Sends the spans still buffered. A no-op when tracing is off. */
export async function stopTracing(): Promise<void> {
  await provider?.shutdown();
}

/**
 * The recorded trace a job belongs to, from the context BullMQ stored when it was added.
 * Undefined when there is none, including an unsampled one, which no backend would have.
 */
export function jobTraceId(job: Job): string | undefined {
  try {
    const carrier = JSON.parse(job.opts.telemetry?.metadata ?? '{}') as { traceparent?: string };
    const [, traceId, , flags] = carrier.traceparent?.split('-') ?? [];
    return traceId && parseInt(flags, 16) & TraceFlags.SAMPLED ? traceId : undefined;
  } catch {
    return undefined;
  }
}
