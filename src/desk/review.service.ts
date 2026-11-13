import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { TenantContext } from '../auth/api-key.guard.js';
import { formatMinor } from '../core/money.js';
import { PrismaService } from '../core/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { ExceptionsService, type ResolveInput } from '../exceptions/exceptions.service.js';
import type { DeskProposalStatus } from '../generated/prisma/enums.js';

interface LockedProposal {
  id: string;
  exception_id: string;
  action: 'manual_match' | 'accept_short' | 'flag_duplicate' | 'needs_human';
  expected_payment_id: string | null;
  status: DeskProposalStatus;
  order_ref: string | null;
  referenced_payment_id: string | null;
}

const SELECT = {
  id: true,
  exceptionId: true,
  source: true,
  promptVersion: true,
  action: true,
  expectedPaymentId: true,
  rationale: true,
  valid: true,
  costUsd: true,
  latencyMs: true,
  status: true,
  reviewedBy: true,
  reviewNote: true,
  reviewedAt: true,
  createdAt: true,
  expectedPayment: { select: { orderRef: true, amountMinor: true } },
  exception: { select: { type: true, status: true } },
} as const;

type Row = Prisma.DeskProposalGetPayload<{ select: typeof SELECT }>;

/** Money as decimal strings, like every other endpoint. */
const present = ({ expectedPayment, costUsd, ...rest }: Row) => ({
  ...rest,
  costUsd: costUsd.toString(),
  expectedPayment: expectedPayment && {
    orderRef: expectedPayment.orderRef,
    amount: formatMinor(expectedPayment.amountMinor),
  },
});

/**
 * The review queue. Accepting a proposal runs the normal resolve flow, with the reviewer as the
 * actor, in the same transaction that marks the proposal accepted. Locks proposal -> exception
 * -> line -> payment; resolution alone locks from the exception on, so the two cannot deadlock.
 */
@Injectable()
export class ReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly exceptions: ExceptionsService,
  ) {}

  list(
    tenantId: string,
    status: DeskProposalStatus,
    limit: number,
    before?: { createdAt: Date; id: string },
  ) {
    return this.prisma
      .forTenant(tenantId, (tx) =>
        tx.deskProposal.findMany({
          where: {
            tenantId,
            status,
            ...(before && {
              OR: [
                { createdAt: { lt: before.createdAt } },
                { createdAt: before.createdAt, id: { lt: before.id } },
              ],
            }),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit,
          select: SELECT,
        }),
      )
      .then((rows) => rows.map(present));
  }

  get(tenantId: string, id: string) {
    return this.prisma.forTenant(tenantId, async (tx) => {
      const proposal = await tx.deskProposal.findFirst({ where: { tenantId, id }, select: SELECT });
      if (!proposal) throw new NotFoundException();
      return present(proposal);
    });
  }

  /** 200 with the proposal, also when the same proposal is accepted again. */
  async accept(tenant: TenantContext, id: string, actor: string, note: string | null) {
    await this.prisma.forTenant(
      tenant.id,
      async (tx) => {
        const proposal = await this.lock(tx, tenant.id, id);
        if (proposal.status === 'accepted') return;
        if (proposal.status !== 'pending') throw new ConflictException(`proposal is ${proposal.status}`);

        await this.exceptions.resolveInTx(
          tx,
          tenant,
          proposal.exception_id,
          this.resolution(proposal, note),
          actor,
          id,
        );
        await tx.$executeRaw`
          UPDATE desk_proposals
          SET status = 'accepted', reviewed_by = ${actor}, reviewed_api_key_id = ${tenant.apiKeyId}::uuid,
              review_note = ${note}, reviewed_at = now()
          WHERE tenant_id = ${tenant.id}::uuid AND id = ${id}::uuid`;
      },
      { timeout: 15_000 },
    );
    return this.get(tenant.id, id);
  }

  /** The exception stays open for a person to resolve by hand. */
  async reject(tenant: TenantContext, id: string, actor: string, reason: string) {
    await this.prisma.forTenant(tenant.id, async (tx) => {
      const proposal = await this.lock(tx, tenant.id, id);
      if (proposal.status === 'rejected') return;
      if (proposal.status !== 'pending') throw new ConflictException(`proposal is ${proposal.status}`);
      await tx.$executeRaw`
        UPDATE desk_proposals
        SET status = 'rejected', reviewed_by = ${actor}, reviewed_api_key_id = ${tenant.apiKeyId}::uuid,
            review_note = ${reason}, reviewed_at = now()
        WHERE tenant_id = ${tenant.id}::uuid AND id = ${id}::uuid`;
    });
    return this.get(tenant.id, id);
  }

  private resolution(proposal: LockedProposal, note: string | null): ResolveInput {
    const reviewerNote = note ?? undefined;
    switch (proposal.action) {
      case 'manual_match':
        return {
          resolution: 'manual_match',
          expectedPaymentId: proposal.expected_payment_id!,
          note: reviewerNote,
        };
      case 'accept_short':
        // The resolve flow writes off against the exception's referenced order.
        if (proposal.expected_payment_id !== proposal.referenced_payment_id) {
          throw new ConflictException('proposal names a different order than the exception references');
        }
        return { resolution: 'accept_short', note: reviewerNote };
      case 'flag_duplicate':
        return {
          resolution: 'dismiss',
          note: `duplicate of ${proposal.order_ref}, already settled${note ? `: ${note}` : ''}`,
        };
      case 'needs_human':
        throw new ConflictException('a needs_human proposal has nothing to apply');
    }
  }

  private async lock(
    tx: Parameters<Parameters<PrismaService['forTenant']>[1]>[0],
    tenantId: string,
    id: string,
  ) {
    const [proposal] = await tx.$queryRaw<LockedProposal[]>`
      SELECT d.id, d.exception_id, d.action::text AS action, d.expected_payment_id, d.status::text AS status,
             p.order_ref, x.expected_payment_id AS referenced_payment_id
      FROM desk_proposals d
      JOIN exceptions x ON x.tenant_id = d.tenant_id AND x.id = d.exception_id
      LEFT JOIN expected_payments p ON p.tenant_id = d.tenant_id AND p.id = d.expected_payment_id
      WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${id}::uuid
      FOR UPDATE OF d`;
    if (!proposal) throw new NotFoundException();
    return proposal;
  }
}
