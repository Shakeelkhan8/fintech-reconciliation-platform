import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { ReviewService } from './review.service.js';

const listQuery = z.object({
  status: z.enum(['pending', 'escalated', 'accepted', 'rejected', 'superseded']).default('pending'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
const cursorShape = z.tuple([z.iso.datetime(), z.uuid()]);
const actor = z.string().trim().min(1).max(100);
const acceptBody = z.object({ actor, note: z.string().trim().min(1).max(1000).optional() });
// A rejection leaves the exception open, so the reason helps whoever picks it up.
const rejectBody = z.object({ actor, reason: z.string().trim().min(1).max(1000) });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
  return parsed.data;
}

const proposalId = (id: string) => {
  if (!z.uuid().safeParse(id).success) throw new NotFoundException();
  return id;
};

@Controller('v1/desk/proposals')
@UseGuards(ApiKeyGuard)
export class ReviewController {
  constructor(private readonly review: ReviewService) {}

  /** Newest first; pending by default: the review queue. */
  @Get()
  async list(@CurrentTenant() tenant: TenantContext, @Query() raw: unknown) {
    const { status, limit, cursor } = parse(listQuery, raw);
    let before: { createdAt: Date; id: string } | undefined;
    if (cursor) {
      const [at, id] = parse(cursorShape, Buffer.from(cursor, 'base64url').toString().split('|'));
      before = { createdAt: new Date(at), id };
    }
    const rows = await this.review.list(tenant.id, status, limit + 1, before);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page,
      next_cursor:
        rows.length > limit && last
          ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url')
          : null,
    };
  }

  @Get(':id')
  get(@CurrentTenant() tenant: TenantContext, @Param('id') id: string) {
    return this.review.get(tenant.id, proposalId(id));
  }

  @Post(':id/accept')
  @HttpCode(200)
  accept(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() raw: unknown) {
    const body = parse(acceptBody, raw);
    return this.review.accept(tenant, proposalId(id), body.actor, body.note ?? null);
  }

  @Post(':id/reject')
  @HttpCode(200)
  reject(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() raw: unknown) {
    const body = parse(rejectBody, raw);
    return this.review.reject(tenant, proposalId(id), body.actor, body.reason);
  }
}
