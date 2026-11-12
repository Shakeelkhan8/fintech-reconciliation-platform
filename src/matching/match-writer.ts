import { Injectable, Module } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { ExceptionType } from '../generated/prisma/enums.js';
import { businessDateStart } from '../core/dates.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { LedgerService, type Posting, type TenantRef } from '../ledger/ledger.service.js';

type Tx = Prisma.TransactionClient;

export interface LineForMatch {
  id: string;
  counterparty: string;
  gross_minor: bigint;
  fee_minor: bigint;
  net_minor: bigint;
  value_date: string;
}

/** Shared by the automatic matcher (pass 1, 2) and manual resolution (pass 0). */
export type MatchPass = 0 | 1 | 2;

export const SYSTEM_ACTOR = 'system:matcher';

/**
 * The only code that applies a line to an expected payment or opens an exception, so an
 * automatic match and a human resolution produce exactly the same rows and postings.
 * Callers hold the row locks; this runs inside their transaction.
 */
@Injectable()
export class MatchWriter {
  constructor(private readonly ledger: LedgerService) {}

  /**
   * Posts Dr bank (net) + Dr fees (fee) [+ Dr writeoff:short_remittance (shortfall)]
   * = Cr receivable (gross + shortfall), clearing the payment's receivable to zero.
   * Returns the ledger transaction id.
   */
  async apply(
    tx: Tx,
    tenant: TenantRef,
    line: LineForMatch,
    paymentId: string,
    pass: MatchPass,
    shortfallMinor = 0n,
  ): Promise<string> {
    const posting: Posting = {
      idempotencyKey: `match:${line.id}`,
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

    await tx.$executeRaw`
      INSERT INTO matches (tenant_id, external_transaction_id, expected_payment_id, pass, amount_minor, ledger_transaction_id)
      VALUES (${tenant.id}::uuid, ${line.id}::uuid, ${paymentId}::uuid, ${pass}, ${line.gross_minor.toString()}::bigint,
              ${ledgerTxId}::uuid)`;
    await tx.$executeRaw`
      UPDATE expected_payments SET status = 'reconciled', updated_at = now()
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${paymentId}::uuid`;
    await tx.$executeRaw`
      UPDATE external_transactions SET status = 'matched'
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${line.id}::uuid`;
    return ledgerTxId;
  }

  /**
   * Opens an exception for a line and records the 'opened' event. A re-run never
   * duplicates it: at most one unresolved exception per (type, line) is a DB constraint.
   */
  async openException(
    tx: Tx,
    tenant: TenantRef,
    lineId: string,
    type: ExceptionType,
    paymentId: string | null,
    details: Record<string, unknown>,
  ): Promise<void> {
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
        INSERT INTO exception_events (tenant_id, exception_id, action, actor, to_status, details)
        VALUES (${tenant.id}::uuid, ${created.id}::uuid, 'opened', ${SYSTEM_ACTOR}, 'open',
                ${JSON.stringify({ type, ...details })}::jsonb)`;
    }
    await tx.$executeRaw`
      UPDATE external_transactions SET status = 'exception'
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${lineId}::uuid`;
  }
}

@Module({
  imports: [LedgerModule],
  providers: [MatchWriter],
  exports: [MatchWriter],
})
export class MatchWriterModule {}
