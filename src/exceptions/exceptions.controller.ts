import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { PrismaService } from '../core/prisma.service.js';
import { ExceptionsService, type ResolveInput } from './exceptions.service.js';

const query = z.object({
  status: z.enum(['open', 'assigned', 'resolved']).optional(),
  type: z
    .enum([
      'unmatched_remittance',
      'ambiguous_match',
      'amount_mismatch',
      'already_reconciled',
      'unsupported_line',
      'returned_order',
      'match_reversed',
      'conflicting_duplicate',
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

const actor = z.string().trim().min(1).max(100);
const assignBody = z.object({ assignee: z.string().trim().min(1).max(100), actor });
const resolveBody = z.discriminatedUnion('resolution', [
  z.object({
    resolution: z.literal('manual_match'),
    expected_payment_id: z.uuid(),
    note: z.string().max(1000).optional(),
    actor,
  }),
  z.object({ resolution: z.literal('accept_short'), note: z.string().max(1000).optional(), actor }),
  // Dismissing moves no money, so the reason is mandatory for the audit trail.
  z.object({ resolution: z.literal('dismiss'), note: z.string().trim().min(1).max(1000), actor }),
]);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
  return parsed.data;
}

const exceptionId = (id: string) => parse(z.uuid(), id);

@Controller('v1/exceptions')
@UseGuards(ApiKeyGuard)
export class ExceptionsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly exceptions: ExceptionsService,
  ) {}

  @Get(':id')
  get(@CurrentTenant() tenant: TenantContext, @Param('id') id: string) {
    return this.exceptions.get(tenant.id, exceptionId(id));
  }

  @Post(':id/assign')
  @HttpCode(200)
  assign(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() raw: unknown) {
    const body = parse(assignBody, raw);
    return this.exceptions.assign(tenant, exceptionId(id), body.assignee, body.actor);
  }

  /** 200 with the current state, also when the same resolution is repeated. */
  @Post(':id/resolve')
  @HttpCode(200)
  resolve(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() raw: unknown) {
    const body = parse(resolveBody, raw);
    const input: ResolveInput =
      body.resolution === 'manual_match'
        ? { resolution: 'manual_match', expectedPaymentId: body.expected_payment_id, note: body.note }
        : body.resolution === 'accept_short'
          ? { resolution: 'accept_short', note: body.note }
          : { resolution: 'dismiss', note: body.note };
    return this.exceptions.resolve(tenant, exceptionId(id), input, body.actor);
  }

  @Get()
  async list(@CurrentTenant() tenant: TenantContext, @Query() raw: unknown) {
    const { status, type, limit, cursor } = parse(query, raw);
    const after = cursor ? decodeCursor(cursor) : null;

    const rows = await this.prisma.forTenant(tenant.id, (tx) =>
      tx.reconException.findMany({
        where: {
          tenantId: tenant.id,
          ...(status && { status }),
          ...(type && { type }),
          ...(after && {
            OR: [
              { createdAt: { lt: after.createdAt } },
              { createdAt: after.createdAt, id: { lt: after.id } },
            ],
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
      }),
    );

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page,
      next_cursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }
}
