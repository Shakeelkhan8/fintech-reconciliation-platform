import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { MatchReversalService } from './match-reversal.service.js';

// Reversing moves money back, so who and why are mandatory for the audit trail.
const unmatchBody = z.object({
  actor: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(1000),
});

@Controller('v1/remittance-lines')
@UseGuards(ApiKeyGuard)
export class RemittanceLinesController {
  constructor(private readonly reversal: MatchReversalService) {}

  /** 200 with the follow-up exception, also when the same line is unmatched again. */
  @Post(':id/unmatch')
  @HttpCode(200)
  unmatch(@CurrentTenant() tenant: TenantContext, @Param('id') id: string, @Body() raw: unknown) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const body = unmatchBody.safeParse(raw);
    if (!body.success) throw new BadRequestException(z.prettifyError(body.error));
    return this.reversal.unmatch(tenant, id, body.data.actor, body.data.reason);
  }
}
