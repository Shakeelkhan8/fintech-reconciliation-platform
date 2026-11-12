import type { Prisma } from '../generated/prisma/client.js';

export const EVENT_TYPES = ['remittance.matched', 'exception.opened', 'exception.resolved'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Must run in the same transaction as the change it describes, so the event exists only if the change commits. */
export async function addOutboxEvent(
  tx: Prisma.TransactionClient,
  tenantId: string,
  type: EventType,
  payload: Record<string, unknown>,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO outbox_events (tenant_id, type, payload)
    VALUES (${tenantId}::uuid, ${type}, ${JSON.stringify(payload)}::jsonb)`;
}
