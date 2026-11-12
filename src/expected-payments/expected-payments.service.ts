import { ConflictException, Injectable } from '@nestjs/common';
import type { TenantContext } from '../auth/api-key.guard.js';
import { businessDateStart } from '../core/dates.js';
import { PrismaService } from '../core/prisma.service.js';
import { LedgerService, type Posting } from '../ledger/ledger.service.js';
import { MatchTrigger } from '../matching/match-trigger.service.js';

export interface NewExpectedPayment {
  orderRef: string; // already upper(trim())
  counterparty: 'courier_a' | 'courier_b' | 'psp_x';
  amountMinor: bigint;
  currency: string;
  expectedDate: string; // YYYY-MM-DD
}

interface StoredRow {
  id: string;
  order_ref: string;
  counterparty: string;
  amount_minor: bigint;
  currency: string;
  expected_date: string;
}

const key = (counterparty: string, orderRef: string) => `${counterparty}|${orderRef}`;

/** Courier COD settles as cash-on-delivery sales; a PSP settles card sales. */
const salesAccount = (counterparty: string) => (counterparty === 'psp_x' ? 'sales:card' : 'sales:cod');

@Injectable()
export class ExpectedPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly matchTrigger: MatchTrigger,
  ) {}

  /**
   * All-or-nothing. A payment already stored with identical data is a no-op; one stored
   * with different data rejects the whole batch with 409, because silently keeping
   * either version would hide a disagreement about money. Each new payment posts
   * Dr receivable:<counterparty> / Cr sales:* in the same DB transaction.
   */
  async create(tenant: TenantContext, items: NewExpectedPayment[]) {
    const result = await this.prisma.$transaction(
      async (tx) => {
        const inserted = await tx.$queryRaw<StoredRow[]>`
          INSERT INTO expected_payments (tenant_id, order_ref, counterparty, amount_minor, currency, expected_date)
          SELECT ${tenant.id}::uuid, t.*
          FROM unnest(
            ${items.map((i) => i.orderRef)}::text[],
            ${items.map((i) => i.counterparty)}::text[],
            ${items.map((i) => i.amountMinor.toString())}::bigint[],
            ${items.map((i) => i.currency)}::text[],
            ${items.map((i) => i.expectedDate)}::date[]
          ) AS t(order_ref, counterparty, amount_minor, currency, expected_date)
          ON CONFLICT (tenant_id, counterparty, order_ref) DO NOTHING
          RETURNING id, order_ref, counterparty, amount_minor, currency, expected_date::text`;

        const insertedKeys = new Set(inserted.map((r) => key(r.counterparty, r.order_ref)));
        const skipped = items.filter((i) => !insertedKeys.has(key(i.counterparty, i.orderRef)));
        if (skipped.length > 0) {
          const stored = await tx.$queryRaw<StoredRow[]>`
            SELECT id, order_ref, counterparty, amount_minor, currency, expected_date::text
            FROM expected_payments
            WHERE tenant_id = ${tenant.id}::uuid
              AND (counterparty, order_ref) IN (
                SELECT * FROM unnest(${skipped.map((i) => i.counterparty)}::text[],
                                     ${skipped.map((i) => i.orderRef)}::text[]))`;
          const byKey = new Map(stored.map((s) => [key(s.counterparty, s.order_ref), s]));
          const conflicts = skipped.filter((i) => {
            const s = byKey.get(key(i.counterparty, i.orderRef));
            return (
              !s ||
              s.amount_minor !== i.amountMinor ||
              s.currency !== i.currency ||
              s.expected_date !== i.expectedDate
            );
          });
          if (conflicts.length > 0) {
            throw new ConflictException({
              message: 'expected payments already exist with different data; nothing was stored',
              conflicts: conflicts
                .slice(0, 20)
                .map((c) => ({ counterparty: c.counterparty, order_ref: c.orderRef })),
            });
          }
        }

        const postings: Posting[] = inserted.map((r) => ({
          idempotencyKey: `expected:${r.id}`,
          kind: 'expected_payment',
          occurredAt: businessDateStart(r.expected_date),
          entries: [
            { account: `receivable:${r.counterparty}`, side: 'debit', amountMinor: r.amount_minor },
            { account: salesAccount(r.counterparty), side: 'credit', amountMinor: r.amount_minor },
          ],
        }));
        await this.ledger.postMany(tx, tenant, postings);

        // Remittances often arrive before their orders and wait (next_attempt_at in the
        // future). Make the ones these payments could match due now: same reference, or
        // no reference (pass 2), for the same counterparty.
        if (inserted.length > 0) {
          await tx.$executeRaw`
            UPDATE external_transactions SET next_attempt_at = now()
            WHERE tenant_id = ${tenant.id}::uuid
              AND status = 'unmatched'
              AND next_attempt_at > now()
              AND counterparty = ANY(${[...new Set(inserted.map((r) => r.counterparty))]}::text[])
              AND (reference IS NULL OR reference = ANY(${inserted.map((r) => r.order_ref)}::text[]))`;
        }

        return { created: inserted.length, unchanged: items.length - inserted.length };
      },
      { timeout: 30_000 },
    );

    if (result.created > 0) await this.matchTrigger.trigger(tenant.id);
    return result;
  }
}
