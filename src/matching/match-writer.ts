import { Injectable, Module } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { ExceptionType } from '../generated/prisma/enums.js';
import { businessDateStart } from '../core/dates.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { formatMinor } from '../core/money.js';
import { LedgerService, type Posting, type TenantRef } from '../ledger/ledger.service.js';
import { addOutboxEvent } from '../webhooks/outbox.js';

type Tx = Prisma.TransactionClient;

export interface LineForMatch {
  id: string;
  counterparty: string;
  gross_minor: bigint;
  fee_minor: bigint;
  net_minor: bigint;
  value_date: string;
}

export type MatchPass = 0 | 1 | 2 | 3; // 0 = manual

export interface Allocation {
  paymentId: string;
  amountMinor: bigint;
}

export const SYSTEM_ACTOR = 'system:matcher';

/** Used by both the matcher and manual resolution, inside the caller's transaction and locks. */
@Injectable()
export class MatchWriter {
  constructor(private readonly ledger: LedgerService) {}

  /** One line settles one payment. Returns the ledger transaction id. */
  apply(
    tx: Tx,
    tenant: TenantRef,
    line: LineForMatch,
    paymentId: string,
    pass: MatchPass,
    shortfallMinor = 0n,
  ) {
    return this.settle(
      tx,
      tenant,
      line,
      [{ paymentId, amountMinor: line.gross_minor }],
      pass,
      shortfallMinor,
    );
  }

  /**
   * Dr bank + Dr fees [+ Dr write-off] = Cr receivable, as one posting for the line, plus
   * one match row per payment. The allocations must add up to the line's gross.
   */
  async settle(
    tx: Tx,
    tenant: TenantRef,
    line: LineForMatch,
    allocations: Allocation[],
    pass: MatchPass,
    shortfallMinor = 0n,
  ): Promise<string> {
    const allocated = allocations.reduce((sum, a) => sum + a.amountMinor, 0n);
    if (allocated !== line.gross_minor) {
      throw new Error(`line ${line.id}: allocations ${allocated} do not add up to gross ${line.gross_minor}`);
    }

    // A reversed line can be matched again, and its first key would return the reversed posting.
    const [{ reversals }] = await tx.$queryRaw<{ reversals: number }[]>`
      SELECT count(DISTINCT ledger_transaction_id)::int AS reversals FROM matches
      WHERE tenant_id = ${tenant.id}::uuid AND external_transaction_id = ${line.id}::uuid
        AND reversed_at IS NOT NULL`;
    const posting: Posting = {
      idempotencyKey: reversals === 0 ? `match:${line.id}` : `match:${line.id}:${reversals + 1}`,
      kind: pass === 0 ? 'manual_match' : 'remittance_match',
      occurredAt: businessDateStart(line.value_date),
      entries: [
        { account: 'bank', side: 'debit' as const, amountMinor: line.net_minor },
        { account: `fees:${line.counterparty}`, side: 'debit' as const, amountMinor: line.fee_minor },
        { account: 'writeoff:short_remittance', side: 'debit' as const, amountMinor: shortfallMinor },
        {
          account: `receivable:${line.counterparty}`,
          side: 'credit' as const,
          amountMinor: line.gross_minor + shortfallMinor,
        },
      ].filter((e) => e.amountMinor > 0n),
    };
    const ledgerTxId = (await this.ledger.postMany(tx, tenant, [posting])).get(posting.idempotencyKey)!;
    const paymentIds = allocations.map((a) => a.paymentId);

    await tx.$executeRaw`
      INSERT INTO matches (tenant_id, external_transaction_id, expected_payment_id, pass, amount_minor, ledger_transaction_id)
      SELECT ${tenant.id}::uuid, ${line.id}::uuid, t.payment_id, ${pass}, t.amount, ${ledgerTxId}::uuid
      FROM unnest(${paymentIds}::uuid[], ${allocations.map((a) => a.amountMinor.toString())}::bigint[])
        AS t(payment_id, amount)`;
    await tx.$executeRaw`
      UPDATE expected_payments SET status = 'reconciled', updated_at = now()
      WHERE tenant_id = ${tenant.id}::uuid AND id = ANY(${paymentIds}::uuid[])`;
    await tx.$executeRaw`
      UPDATE external_transactions SET status = 'matched'
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${line.id}::uuid`;

    const orders = await tx.$queryRaw<{ id: string; order_ref: string }[]>`
      SELECT id, order_ref FROM expected_payments
      WHERE tenant_id = ${tenant.id}::uuid AND id = ANY(${paymentIds}::uuid[])`;
    const orderRefs = new Map(orders.map((o) => [o.id, o.order_ref]));
    await addOutboxEvent(tx, tenant.id, 'remittance.matched', {
      line_id: line.id,
      pass,
      counterparty: line.counterparty,
      gross: formatMinor(line.gross_minor),
      fee: formatMinor(line.fee_minor),
      net: formatMinor(line.net_minor),
      ledger_transaction_id: ledgerTxId,
      orders: allocations.map((a) => ({
        expected_payment_id: a.paymentId,
        order_ref: orderRefs.get(a.paymentId),
        amount: formatMinor(a.amountMinor),
      })),
    });
    return ledgerTxId;
  }

  /** A returned parcel: the courier keeps the RTO charge. Dr rto:<counterparty> / Cr bank. */
  async postReturnCharge(tx: Tx, tenant: TenantRef, line: LineForMatch): Promise<void> {
    await this.ledger.postMany(tx, tenant, [
      {
        idempotencyKey: `rto:${line.id}`,
        kind: 'rto_charge',
        occurredAt: businessDateStart(line.value_date),
        entries: [
          { account: `rto:${line.counterparty}`, side: 'debit', amountMinor: line.fee_minor },
          { account: 'bank', side: 'credit', amountMinor: line.fee_minor },
        ],
      },
    ]);
    await tx.$executeRaw`
      UPDATE external_transactions SET status = 'posted'
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${line.id}::uuid`;
  }

  /**
   * Opens an exception and moves the line into 'exception', out of the matcher's reach. A DB
   * constraint allows one unresolved exception per (type, line), so re-runs never duplicate it.
   * Returns the new exception's id, or null when one was already open.
   */
  async openException(
    tx: Tx,
    tenant: TenantRef,
    lineId: string,
    type: ExceptionType,
    paymentId: string | null,
    details: Record<string, unknown>,
    actor: { name: string; apiKeyId: string | null } = { name: SYSTEM_ACTOR, apiKeyId: null },
  ): Promise<string | null> {
    const id = await this.recordException(tx, tenant, lineId, type, paymentId, details, actor);
    await tx.$executeRaw`
      UPDATE external_transactions SET status = 'exception'
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${lineId}::uuid`;
    return id;
  }

  /**
   * The exception, its audit event and its outbox event, without touching the line: for an
   * exception about a line that may already be matched and posted (a changed duplicate of it).
   */
  async recordException(
    tx: Tx,
    tenant: Pick<TenantRef, 'id'>,
    lineId: string,
    type: ExceptionType,
    paymentId: string | null,
    details: Record<string, unknown>,
    actor: { name: string; apiKeyId: string | null } = { name: SYSTEM_ACTOR, apiKeyId: null },
  ): Promise<string | null> {
    const [created] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO exceptions (tenant_id, type, external_transaction_id, expected_payment_id, details)
      VALUES (${tenant.id}::uuid, ${type}::exception_type, ${lineId}::uuid, ${paymentId}::uuid,
              ${JSON.stringify(details)}::jsonb)
      ON CONFLICT (tenant_id, type, external_transaction_id)
        WHERE status <> 'resolved' AND external_transaction_id IS NOT NULL
      DO NOTHING
      RETURNING id`;
    if (created) {
      await tx.$executeRaw`
        INSERT INTO exception_events (tenant_id, exception_id, action, actor, api_key_id, to_status, details)
        VALUES (${tenant.id}::uuid, ${created.id}::uuid, 'opened', ${actor.name}, ${actor.apiKeyId}::uuid, 'open',
                ${JSON.stringify({ type, ...details })}::jsonb)`;
      await addOutboxEvent(tx, tenant.id, 'exception.opened', {
        exception_id: created.id,
        type,
        line_id: lineId,
        expected_payment_id: paymentId,
        details,
      });
    }
    return created?.id ?? null;
  }
}

@Module({
  imports: [LedgerModule],
  providers: [MatchWriter],
  exports: [MatchWriter],
})
export class MatchWriterModule {}
