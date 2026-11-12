import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { ExceptionType } from '../generated/prisma/enums.js';
import { businessDateStart } from '../core/dates.js';
import { formatMinor } from '../core/money.js';
import { PrismaService } from '../core/prisma.service.js';
import { LedgerService, type Posting, type TenantRef } from '../ledger/ledger.service.js';

/** v0.1 constants; DESIGN.md plans them as per-tenant settings. */
export const MATCH_WINDOW_DAYS = 14;
export const UNMATCHED_GRACE_HOURS = 72;
export const RETRY_AFTER_MINUTES = 15;
const MAX_ROWS_PER_RUN = 5_000;

export type Outcome = 'matched' | 'exception' | 'deferred';

interface ExternalRow {
  id: string;
  counterparty: string;
  reference: string | null;
  gross_minor: bigint;
  fee_minor: bigint;
  net_minor: bigint;
  currency: string;
  value_date: string;
  created_at: Date;
}

type Tx = Prisma.TransactionClient;

/**
 * Matches one external row per DB transaction (docs/DESIGN.md §4).
 *
 * Concurrency: the row is claimed with FOR UPDATE SKIP LOCKED, so parallel runners
 * never work on the same row. Candidate expected payments are locked with plain
 * FOR UPDATE in id order: a runner waits rather than skipping, so a locked candidate
 * is never miscounted as missing, and Postgres re-checks `status = 'open'` after the
 * wait. The DB backstops all of it: one match per external row and per expected
 * payment, one posting per idempotency key.
 *
 * It refuses to guess. Pass 1 needs the order reference to hit exactly one open payment
 * with the same amount. Pass 2 runs only for lines with no reference and needs exactly
 * one candidate. Everything else becomes an exception or waits for more data.
 */
@Injectable()
export class MatchRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  /** Drains the tenant's due rows. Safe to run concurrently and repeatedly. */
  async runTenant(tenantId: string): Promise<Record<Outcome, number>> {
    const counts: Record<Outcome, number> = { matched: 0, exception: 0, deferred: 0 };
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, currency: true },
    });
    if (!tenant) return counts;

    for (let i = 0; i < MAX_ROWS_PER_RUN; i++) {
      const outcome = await this.matchOne(tenant);
      if (outcome === null) break;
      counts[outcome]++;
    }
    return counts;
  }

  /** Returns null when no due row is left. */
  async matchOne(tenant: TenantRef): Promise<Outcome | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<ExternalRow[]>`
          SELECT id, counterparty, reference, gross_minor, fee_minor, net_minor, currency,
                 value_date::text AS value_date, created_at
          FROM external_transactions
          WHERE tenant_id = ${tenant.id}::uuid AND status = 'unmatched' AND next_attempt_at <= now()
          ORDER BY next_attempt_at -- served by the partial index; adding id forced a sort of every due row
          LIMIT 1
          FOR UPDATE SKIP LOCKED`;
        if (!row) return null;

        if (row.currency !== tenant.currency || row.gross_minor <= 0n || row.net_minor < 0n) {
          return this.openException(tx, tenant, row, 'unsupported_line', null, {
            reason:
              row.currency !== tenant.currency
                ? `currency ${row.currency} is not the tenant currency ${tenant.currency}`
                : 'zero gross or negative net (returns and fee-only lines are pass 3)',
          });
        }

        return row.reference === null ? this.pass2(tx, tenant, row) : this.pass1(tx, tenant, row);
      },
      { timeout: 15_000 },
    );
  }

  private async pass1(tx: Tx, tenant: TenantRef, row: ExternalRow): Promise<Outcome> {
    const [payment] = await tx.$queryRaw<
      { id: string; amount_minor: bigint; currency: string; status: string }[]
    >`
      SELECT id, amount_minor, currency, status FROM expected_payments
      WHERE tenant_id = ${tenant.id}::uuid
        AND counterparty = ${row.counterparty}
        AND order_ref = ${row.reference}
      FOR UPDATE`;

    // The order may simply not be loaded yet. Waiting beats matching it to another order.
    if (!payment) return this.deferOrGiveUp(tx, tenant, row);
    if (payment.status !== 'open') {
      return this.openException(tx, tenant, row, 'already_reconciled', payment.id, {
        expected_payment_status: payment.status,
      });
    }
    if (payment.amount_minor !== row.gross_minor || payment.currency !== row.currency) {
      return this.openException(tx, tenant, row, 'amount_mismatch', payment.id, {
        expected: formatMinor(payment.amount_minor),
        remitted: formatMinor(row.gross_minor),
        currency: row.currency,
      });
    }
    return this.match(tx, tenant, row, payment.id, 1);
  }

  private async pass2(tx: Tx, tenant: TenantRef, row: ExternalRow): Promise<Outcome> {
    const candidates = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM expected_payments
      WHERE tenant_id = ${tenant.id}::uuid
        AND counterparty = ${row.counterparty}
        AND currency = ${row.currency}
        AND amount_minor = ${row.gross_minor.toString()}::bigint
        AND status = 'open'
        AND expected_date BETWEEN ${row.value_date}::date - ${MATCH_WINDOW_DAYS}::int AND ${row.value_date}::date
      ORDER BY id
      FOR UPDATE`;

    if (candidates.length === 1) return this.match(tx, tenant, row, candidates[0].id, 2);
    if (candidates.length > 1) {
      return this.openException(tx, tenant, row, 'ambiguous_match', null, {
        candidate_count: candidates.length,
        candidates: candidates.slice(0, 20).map((c) => c.id),
      });
    }
    return this.deferOrGiveUp(tx, tenant, row);
  }

  /**
   * Dr bank (net) + Dr fees (fee) = Cr receivable (gross). The receivable posted when the
   * expected payment was created is cleared to zero by this posting.
   */
  private async match(tx: Tx, tenant: TenantRef, row: ExternalRow, paymentId: string, pass: 1 | 2) {
    const posting: Posting = {
      idempotencyKey: `match:${row.id}`,
      kind: 'remittance_match',
      occurredAt: businessDateStart(row.value_date),
      entries: [
        { account: 'bank', side: 'debit' as const, amountMinor: row.net_minor },
        { account: `fees:${row.counterparty}`, side: 'debit' as const, amountMinor: row.fee_minor },
        { account: `receivable:${row.counterparty}`, side: 'credit' as const, amountMinor: row.gross_minor },
      ].filter((e) => e.amountMinor > 0n),
    };
    const ledgerTxId = (await this.ledger.postMany(tx, tenant, [posting])).get(posting.idempotencyKey)!;

    await tx.$executeRaw`
      INSERT INTO matches (tenant_id, external_transaction_id, expected_payment_id, pass, amount_minor, ledger_transaction_id)
      VALUES (${tenant.id}::uuid, ${row.id}::uuid, ${paymentId}::uuid, ${pass}, ${row.gross_minor.toString()}::bigint,
              ${ledgerTxId}::uuid)`;
    await tx.$executeRaw`
      UPDATE expected_payments SET status = 'reconciled', updated_at = now()
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${paymentId}::uuid`;
    await tx.$executeRaw`
      UPDATE external_transactions SET status = 'matched'
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${row.id}::uuid`;
    return 'matched' as const;
  }

  private async deferOrGiveUp(tx: Tx, tenant: TenantRef, row: ExternalRow): Promise<Outcome> {
    const ageHours = (Date.now() - row.created_at.getTime()) / 3_600_000;
    if (ageHours >= UNMATCHED_GRACE_HOURS) {
      return this.openException(tx, tenant, row, 'unmatched_remittance', null, {
        reason: `no matching expected payment within ${UNMATCHED_GRACE_HOURS} hours`,
      });
    }
    await tx.$executeRaw`
      UPDATE external_transactions
      SET next_attempt_at = now() + make_interval(mins => ${RETRY_AFTER_MINUTES}::int)
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${row.id}::uuid`;
    return 'deferred';
  }

  private async openException(
    tx: Tx,
    tenant: TenantRef,
    row: ExternalRow,
    type: ExceptionType,
    paymentId: string | null,
    details: Record<string, unknown>,
  ): Promise<Outcome> {
    await tx.$executeRaw`
      INSERT INTO exceptions (tenant_id, type, external_transaction_id, expected_payment_id, details)
      VALUES (${tenant.id}::uuid, ${type}::exception_type, ${row.id}::uuid, ${paymentId}::uuid,
              ${JSON.stringify(details)}::jsonb)
      ON CONFLICT (tenant_id, type, external_transaction_id)
        WHERE status <> 'resolved' AND external_transaction_id IS NOT NULL
      DO NOTHING`;
    await tx.$executeRaw`
      UPDATE external_transactions SET status = 'exception'
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${row.id}::uuid`;
    return 'exception';
  }
}
