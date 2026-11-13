import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { TenantContext } from '../auth/api-key.guard.js';
import { formatMinor } from '../core/money.js';
import { PrismaService } from '../core/prisma.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { addOutboxEvent } from '../webhooks/outbox.js';
import { MatchWriter } from './match-writer.js';

interface ActiveMatch {
  expected_payment_id: string;
  amount_minor: bigint;
  ledger_transaction_id: string;
}

export interface UnmatchResult {
  line_id: string;
  exception_id: string;
}

/**
 * Undoes a match: the posting is reversed in the ledger (never edited), the payments reopen,
 * and the line goes back to a person as a match_reversed exception. Locks line -> payments
 * in id order, like the matcher, so the two cannot deadlock.
 */
@Injectable()
export class MatchReversalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly writer: MatchWriter,
  ) {}

  async unmatch(
    tenant: TenantContext,
    lineId: string,
    actor: string,
    reason: string,
  ): Promise<UnmatchResult> {
    return this.prisma.forTenant(
      tenant.id,
      async (tx) => {
        const [line] = await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM external_transactions
          WHERE tenant_id = ${tenant.id}::uuid AND id = ${lineId}::uuid
          FOR UPDATE`;
        if (!line) throw new NotFoundException();

        if (line.status !== 'matched') {
          // A retry after success finds the exception the first call opened.
          const [open] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM exceptions
            WHERE tenant_id = ${tenant.id}::uuid AND external_transaction_id = ${lineId}::uuid
              AND type = 'match_reversed' AND status <> 'resolved'`;
          if (open) return { line_id: lineId, exception_id: open.id };
          throw new ConflictException(
            `remittance line is ${line.status}; only a matched line can be unmatched`,
          );
        }

        const matches = await tx.$queryRaw<ActiveMatch[]>`
          SELECT expected_payment_id, amount_minor, ledger_transaction_id FROM matches
          WHERE tenant_id = ${tenant.id}::uuid AND external_transaction_id = ${lineId}::uuid
            AND reversed_at IS NULL
          FOR UPDATE`;
        if (matches.length === 0) throw new Error(`line ${lineId} is matched but has no active match`);
        const paymentIds = matches.map((m) => m.expected_payment_id);
        const payments = await tx.$queryRaw<{ id: string; order_ref: string }[]>`
          SELECT id, order_ref FROM expected_payments
          WHERE tenant_id = ${tenant.id}::uuid AND id = ANY(${paymentIds}::uuid[])
          ORDER BY id
          FOR UPDATE`;

        // Every allocation of a line shares the line's one posting.
        const postingId = matches[0].ledger_transaction_id;
        const reversalId = await this.ledger.reverse(tx, tenant.id, postingId, 'match_reversal');
        await tx.$executeRaw`
          UPDATE matches SET reversed_at = now(), reversal_ledger_transaction_id = ${reversalId}::uuid
          WHERE tenant_id = ${tenant.id}::uuid AND external_transaction_id = ${lineId}::uuid
            AND reversed_at IS NULL`;
        await tx.$executeRaw`
          UPDATE expected_payments SET status = 'open', updated_at = now()
          WHERE tenant_id = ${tenant.id}::uuid AND id = ANY(${paymentIds}::uuid[])`;

        const orderRefs = new Map(payments.map((p) => [p.id, p.order_ref]));
        const details = {
          reason,
          reversed_ledger_transaction_id: postingId,
          reversal_ledger_transaction_id: reversalId,
          orders: matches.map((m) => ({
            expected_payment_id: m.expected_payment_id,
            order_ref: orderRefs.get(m.expected_payment_id),
            amount: formatMinor(m.amount_minor),
          })),
        };
        const exceptionId = await this.writer.openException(
          tx,
          tenant,
          lineId,
          'match_reversed',
          paymentIds.length === 1 ? paymentIds[0] : null,
          details,
          { name: actor, apiKeyId: tenant.apiKeyId },
        );
        if (!exceptionId) throw new Error(`line ${lineId} already had an open match_reversed exception`);
        await addOutboxEvent(tx, tenant.id, 'remittance.unmatched', {
          line_id: lineId,
          exception_id: exceptionId,
          actor,
          ...details,
        });
        return { line_id: lineId, exception_id: exceptionId };
      },
      { timeout: 15_000 },
    );
  }
}
