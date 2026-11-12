import { BadRequestException, Controller, Get, Module, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { PrismaService } from '../core/prisma.service.js';

const query = z.object({
  status: z.enum(['open', 'assigned', 'resolved']).optional(),
  type: z
    .enum([
      'unmatched_remittance',
      'ambiguous_match',
      'amount_mismatch',
      'already_reconciled',
      'unsupported_line',
    ])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});

/** Opaque cursor over (created_at, id) descending: stable under concurrent inserts. */
const encodeCursor = (createdAt: Date, id: string) =>
  Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
const cursorShape = z.tuple([z.iso.datetime(), z.uuid()]);

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const parsed = cursorShape.safeParse(Buffer.from(cursor, 'base64url').toString().split('|'));
  if (!parsed.success) throw new BadRequestException('invalid cursor');
  return { createdAt: new Date(parsed.data[0]), id: parsed.data[1] };
}

/** Read-only in this milestone; assign and resolve come with the audit trail. */
@Controller('v1/exceptions')
@UseGuards(ApiKeyGuard)
export class ExceptionsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@CurrentTenant() tenant: TenantContext, @Query() raw: unknown) {
    const parsed = query.safeParse(raw);
    if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
    const { status, type, limit, cursor } = parsed.data;
    const after = cursor ? decodeCursor(cursor) : null;

    const rows = await this.prisma.reconException.findMany({
      where: {
        tenantId: tenant.id,
        ...(status && { status }),
        ...(type && { type }),
        ...(after && {
          OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        type: true,
        status: true,
        externalTransactionId: true,
        expectedPaymentId: true,
        details: true,
        createdAt: true,
      },
    });

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page,
      next_cursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }
}

@Module({ controllers: [ExceptionsController] })
export class ExceptionsApiModule {}
