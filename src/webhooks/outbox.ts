import { context, propagation, trace, TraceFlags } from '@opentelemetry/api';
import type { Prisma } from '../generated/prisma/client.js';

export const EVENT_TYPES = [
  'remittance.matched',
  'remittance.unmatched',
  'exception.opened',
  'exception.resolved',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Must run in the same transaction as the change it describes, so the event exists only if the change commits. */
export async function addOutboxEvent(
  tx: Prisma.TransactionClient,
  tenantId: string,
  type: EventType,
  payload: Record<string, unknown>,
): Promise<void> {
  // Only a recorded trace is worth joining later; timer-driven work carries an unsampled one.
  const span = trace.getSpan(context.active());
  let traceContext: string | null = null;
  if (span && span.spanContext().traceFlags & TraceFlags.SAMPLED) {
    const carrier: Record<string, string> = {};
    propagation.inject(context.active(), carrier);
    traceContext = JSON.stringify(carrier);
  }
  await tx.$executeRaw`
    INSERT INTO outbox_events (tenant_id, type, payload, trace_context)
    VALUES (${tenantId}::uuid, ${type}, ${JSON.stringify(payload)}::jsonb, ${traceContext})`;
}
