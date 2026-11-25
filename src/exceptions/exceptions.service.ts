import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { ExceptionResolution, ExceptionStatus, ExceptionType } from '../generated/prisma/enums.js';
import type { TenantContext } from '../auth/api-key.guard.js';
import { formatMinor } from '../core/money.js';
import { PrismaService } from '../core/prisma.service.js';
import { MatchWriter } from '../matching/match-writer.js';
import { addOutboxEvent } from '../webhooks/outbox.js';

type Tx = Prisma.TransactionClient;

export type ResolveInput =
  | { resolution: 'manual_match'; expectedPaymentId: string; note?: string }
  | { resolution: 'accept_short'; note?: string }
  | { resolution: 'dismiss'; note: string };

interface LockedException {
  id: string;
  type: ExceptionType;
  status: ExceptionStatus;
  assignee: string | null;
  resolution: ExceptionResolution | null;
  external_transaction_id: string | null;
  expected_payment_id: string | null;
}

interface LockedLine {
  id: string;
  status: string;
  counterparty: string;
  currency: string;
  gross_minor: bigint;
  fee_minor: bigint;
  net_minor: bigint;
  value_date: string;
}

interface LockedPayment {
  id: string;
  status: string;
  counterparty: string;
  currency: string;
  amount_minor: bigint;
}

/**
 * Locks exception -> line -> payment in that order. The matcher never claims lines in
 * 'exception' status, so the two can't deadlock. Repeating a resolution is a no-op.
 */
@Injectable()
export class ExceptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: MatchWriter,
  ) {}

  async assign(tenant: TenantContext, id: string, assignee: string, actor: string) {
    await this.prisma.forTenant(tenant.id, async (tx) => {
      const exc = await this.lockException(tx, tenant.id, id);
      if (exc.status === 'resolved') throw new ConflictException('exception is already resolved');
      if (exc.status === 'assigned' && exc.assignee === assignee) return; // already in place

      await tx.$executeRaw`
        UPDATE exceptions SET status = 'assigned', assignee = ${assignee}, updated_at = now()
        WHERE tenant_id = ${tenant.id}::uuid AND id = ${id}::uuid`;
      await this.event(tx, tenant, id, 'assigned', actor, exc.status, 'assigned', {
        assignee,
        previous_assignee: exc.assignee,
      });
    });
    return this.get(tenant.id, id);
  }

  async resolve(tenant: TenantContext, id: string, input: ResolveInput, actor: string) {
    await this.prisma.forTenant(tenant.id, (tx) => this.resolveInTx(tx, tenant, id, input, actor), {
      timeout: 15_000,
    });
    return this.get(tenant.id, id);
  }

  /**
   * The resolution itself, in the caller's tenant transaction, so accepting a desk proposal and
   * resolving its exception commit together. Any other pending proposal is superseded.
   */
  async resolveInTx(
    tx: Tx,
    tenant: TenantContext,
    id: string,
    input: ResolveInput,
    actor: string,
    acceptedProposalId: string | null = null,
  ): Promise<void> {
    const exc = await this.lockException(tx, tenant.id, id);
    if (exc.status === 'resolved') {
      const same =
        exc.resolution === input.resolution &&
        (input.resolution !== 'manual_match' || exc.expected_payment_id === input.expectedPaymentId);
      if (same) return; // replay of the same decision
      throw new ConflictException(`exception is already resolved as ${exc.resolution}`);
    }

    if (exc.type === 'conflicting_duplicate' && input.resolution !== 'dismiss') {
      throw new UnprocessableEntityException(
        'a changed duplicate can only be dismissed: the stored version is kept, and a wrong match is undone with unmatch',
      );
    }

    let paymentId = exc.expected_payment_id;
    const eventDetails: Record<string, unknown> = {
      resolution: input.resolution,
      note: input.note ?? null,
      ...(acceptedProposalId && { desk_proposal_id: acceptedProposalId }),
    };

    if (input.resolution === 'dismiss') {
      // A changed duplicate is about the stored line, which may be matched and posted: leave it.
      if (exc.external_transaction_id && exc.type !== 'conflicting_duplicate') {
        await tx.$executeRaw`
          UPDATE external_transactions SET status = 'dismissed'
          WHERE tenant_id = ${tenant.id}::uuid AND id = ${exc.external_transaction_id}::uuid
            AND status = 'exception'`;
      }
    } else {
      const line = await this.lockLine(tx, tenant.id, exc);
      if (input.resolution === 'manual_match') {
        paymentId = input.expectedPaymentId;
        const payment = await this.lockOpenPayment(tx, tenant.id, paymentId, line);
        if (payment.amount_minor !== line.gross_minor) {
          throw new UnprocessableEntityException(
            `amounts differ (expected ${formatMinor(payment.amount_minor)}, remitted ${formatMinor(line.gross_minor)}); ` +
              'use accept_short for a short remittance',
          );
        }
        await this.writer.apply(tx, tenant, line, paymentId, 0);
      } else {
        if (exc.type !== 'amount_mismatch' || !paymentId) {
          throw new UnprocessableEntityException('accept_short applies only to amount_mismatch exceptions');
        }
        const payment = await this.lockOpenPayment(tx, tenant.id, paymentId, line);
        const shortfall = payment.amount_minor - line.gross_minor;
        if (shortfall <= 0n) {
          throw new UnprocessableEntityException(
            'remitted amount is not less than expected; overpayments are not supported yet',
          );
        }
        await this.writer.apply(tx, tenant, line, paymentId, 0, shortfall);
        eventDetails.shortfall = formatMinor(shortfall);
      }
      eventDetails.expected_payment_id = paymentId;
    }

    await tx.$executeRaw`
      UPDATE exceptions
      SET status = 'resolved', resolution = ${input.resolution}::exception_resolution,
          resolution_note = ${input.note ?? null}, resolved_at = now(), updated_at = now(),
          expected_payment_id = ${paymentId}::uuid
      WHERE tenant_id = ${tenant.id}::uuid AND id = ${id}::uuid`;
    await this.event(tx, tenant, id, 'resolved', actor, exc.status, 'resolved', eventDetails);
    await addOutboxEvent(tx, tenant.id, 'exception.resolved', {
      exception_id: id,
      type: exc.type,
      actor,
      ...eventDetails,
    });
    await tx.$executeRaw`
      UPDATE desk_proposals SET status = 'superseded'
      WHERE tenant_id = ${tenant.id}::uuid AND exception_id = ${id}::uuid AND status = 'pending'
        AND id IS DISTINCT FROM ${acceptedProposalId}::uuid`;
  }

  async get(tenantId: string, id: string) {
    const exc = await this.prisma.forTenant(tenantId, (tx) =>
      tx.reconException.findFirst({
        where: { tenantId, id },
        select: {
          id: true,
          type: true,
          status: true,
          assignee: true,
          resolution: true,
          resolutionNote: true,
          resolvedAt: true,
          details: true,
          createdAt: true,
          expectedPaymentId: true,
          externalTransaction: {
            select: {
              id: true,
              status: true,
              counterparty: true,
              reference: true,
              grossMinor: true,
              feeMinor: true,
              netMinor: true,
              currency: true,
              valueDate: true,
            },
          },
          events: {
            orderBy: { id: 'asc' },
            select: {
              action: true,
              actor: true,
              fromStatus: true,
              toStatus: true,
              details: true,
              createdAt: true,
            },
          },
        },
      }),
    );
    if (!exc) throw new NotFoundException();
    const { externalTransaction: line, ...rest } = exc;
    return {
      ...rest,
      externalTransaction: line && {
        id: line.id,
        status: line.status,
        counterparty: line.counterparty,
        reference: line.reference,
        currency: line.currency,
        gross: formatMinor(line.grossMinor),
        fee: formatMinor(line.feeMinor),
        net: formatMinor(line.netMinor),
        valueDate: line.valueDate.toISOString().slice(0, 10),
      },
    };
  }

  private async lockException(tx: Tx, tenantId: string, id: string): Promise<LockedException> {
    const [exc] = await tx.$queryRaw<LockedException[]>`
      SELECT id, type, status, assignee, resolution, external_transaction_id, expected_payment_id
      FROM exceptions WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid
      FOR UPDATE`;
    if (!exc) throw new NotFoundException();
    return exc;
  }

  private async lockLine(tx: Tx, tenantId: string, exc: LockedException): Promise<LockedLine> {
    if (!exc.external_transaction_id) {
      throw new UnprocessableEntityException('exception has no remittance line');
    }
    const [line] = await tx.$queryRaw<LockedLine[]>`
      SELECT id, status, counterparty, currency, gross_minor, fee_minor, net_minor, value_date::text AS value_date
      FROM external_transactions
      WHERE tenant_id = ${tenantId}::uuid AND id = ${exc.external_transaction_id}::uuid
      FOR UPDATE`;
    if (!line || line.status !== 'exception') {
      throw new ConflictException(`remittance line is ${line?.status ?? 'missing'}, not awaiting a decision`);
    }
    return line;
  }

  /** Waits for any concurrent writer, then checks the payment is still open. */
  private async lockOpenPayment(tx: Tx, tenantId: string, paymentId: string, line: LockedLine) {
    const [payment] = await tx.$queryRaw<LockedPayment[]>`
      SELECT id, status, counterparty, currency, amount_minor FROM expected_payments
      WHERE tenant_id = ${tenantId}::uuid AND id = ${paymentId}::uuid
      FOR UPDATE`;
    if (!payment) throw new UnprocessableEntityException('expected payment not found');
    if (payment.status !== 'open') throw new ConflictException(`expected payment is ${payment.status}`);
    if (payment.counterparty !== line.counterparty || payment.currency !== line.currency) {
      throw new UnprocessableEntityException('expected payment has a different counterparty or currency');
    }
    return payment;
  }

  private async event(
    tx: Tx,
    tenant: TenantContext,
    exceptionId: string,
    action: 'assigned' | 'resolved',
    actor: string,
    from: ExceptionStatus,
    to: ExceptionStatus,
    details: Record<string, unknown>,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO exception_events (tenant_id, exception_id, action, actor, api_key_id, from_status, to_status, details)
      VALUES (${tenant.id}::uuid, ${exceptionId}::uuid, ${action}::exception_action, ${actor},
              ${tenant.apiKeyId}::uuid, ${from}::exception_status, ${to}::exception_status,
              ${JSON.stringify(details)}::jsonb)`;
  }
}
