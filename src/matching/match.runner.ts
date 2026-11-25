import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { ExceptionType } from '../generated/prisma/enums.js';
import { formatMinor } from '../core/money.js';
import { PrismaService } from '../core/prisma.service.js';
import type { TenantRef } from '../ledger/ledger.service.js';
import { MatchWriter } from './match-writer.js';
import { splitReferences } from './references.js';

/** v0.1 constants; DESIGN.md plans them as per-tenant settings. */
export const MATCH_WINDOW_DAYS = 14;
export const UNMATCHED_GRACE_HOURS = 72;
export const RETRY_AFTER_MINUTES = 15;
/** A run stops here and queues the next, so one tenant's backlog can't hold a worker slot for long. */
export const MAX_ROWS_PER_RUN = 5_000;

export type Outcome = 'matched' | 'exception' | 'deferred' | 'posted';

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
 * Matches one remittance line per DB transaction. Lines are claimed with SKIP LOCKED;
 * candidate payments are locked with a plain FOR UPDATE, so a busy candidate is waited
 * for rather than skipped and miscounted. Anything that isn't one exact candidate
 * becomes an exception or waits for more data.
 */
@Injectable()
export class MatchRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: MatchWriter,
  ) {}

  /** Drains the tenant's due rows. Safe to run concurrently and repeatedly. */
  async runTenant(tenantId: string): Promise<Record<Outcome, number>> {
    const counts: Record<Outcome, number> = { matched: 0, exception: 0, deferred: 0, posted: 0 };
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

        if (row.currency !== tenant.currency) {
          return this.openException(tx, tenant, row, 'unsupported_line', null, {
            reason: `currency ${row.currency} is not the tenant currency ${tenant.currency}`,
          });
        }
        if (row.gross_minor === 0n && row.fee_minor > 0n) return this.returnedParcel(tx, tenant, row);
        if (row.gross_minor <= 0n || row.net_minor < 0n) {
          return this.openException(tx, tenant, row, 'unsupported_line', null, {
            reason: 'nothing collected and nothing charged, or fees above the collected amount',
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

    if (!payment) {
      // One parcel for several orders ("ORD-1 / ORD-2"). The whole reference is tried
      // first, so a real reference that contains a separator is never split.
      const refs = splitReferences(row.reference!);
      if (refs.length > 1) return this.pass3(tx, tenant, row, refs);
      // The order may simply not be loaded yet. Waiting beats matching it to another order.
      return this.deferOrGiveUp(tx, tenant, row);
    }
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

  /** Matches only if every order exists, is open, and the amounts add up exactly. */
  private async pass3(tx: Tx, tenant: TenantRef, row: ExternalRow, refs: string[]): Promise<Outcome> {
    const payments = await tx.$queryRaw<
      { id: string; order_ref: string; amount_minor: bigint; currency: string; status: string }[]
    >`
      SELECT id, order_ref, amount_minor, currency, status FROM expected_payments
      WHERE tenant_id = ${tenant.id}::uuid
        AND counterparty = ${row.counterparty}
        AND order_ref = ANY(${refs}::text[])
      ORDER BY id
      FOR UPDATE`;

    if (payments.length < refs.length) return this.deferOrGiveUp(tx, tenant, row);

    const closed = payments.filter((p) => p.status !== 'open');
    if (closed.length > 0) {
      return this.openException(tx, tenant, row, 'already_reconciled', closed[0].id, {
        orders: refs,
        already_closed: closed.map((p) => p.order_ref),
      });
    }

    const total = payments.reduce((sum, p) => sum + p.amount_minor, 0n);
    if (total !== row.gross_minor || payments.some((p) => p.currency !== row.currency)) {
      return this.openException(tx, tenant, row, 'amount_mismatch', null, {
        orders: refs,
        expected: formatMinor(total),
        remitted: formatMinor(row.gross_minor),
        currency: row.currency,
      });
    }

    await this.writer.settle(
      tx,
      tenant,
      row,
      payments.map((p) => ({ paymentId: p.id, amountMinor: p.amount_minor })),
      3,
    );
    return 'matched';
  }

  /**
   * Nothing collected, an RTO charge deducted. If the order is still expected, someone
   * must cancel it, so it becomes an exception and nothing is posted.
   */
  private async returnedParcel(tx: Tx, tenant: TenantRef, row: ExternalRow): Promise<Outcome> {
    if (row.reference !== null) {
      const [payment] = await tx.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status FROM expected_payments
        WHERE tenant_id = ${tenant.id}::uuid
          AND counterparty = ${row.counterparty}
          AND order_ref = ${row.reference}
        FOR UPDATE`;
      if (payment?.status === 'open') {
        return this.openException(tx, tenant, row, 'returned_order', payment.id, {
          rto_charge: formatMinor(row.fee_minor),
        });
      }
    }
    await this.writer.postReturnCharge(tx, tenant, row);
    return 'posted';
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

  private async match(tx: Tx, tenant: TenantRef, row: ExternalRow, paymentId: string, pass: 1 | 2) {
    await this.writer.apply(tx, tenant, row, paymentId, pass);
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
    await this.writer.openException(tx, tenant, row.id, type, paymentId, details);
    return 'exception';
  }
}
