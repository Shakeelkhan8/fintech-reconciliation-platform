import { Controller, Get, NotFoundException, Param, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { CandidateFinder } from './candidates.js';

@Controller('v1/exceptions')
@UseGuards(ApiKeyGuard)
export class DeskController {
  constructor(private readonly candidates: CandidateFinder) {}

  /** What could explain the exception's line, for a person or the desk to choose from. */
  @Get(':id/candidates')
  list(@CurrentTenant() tenant: TenantContext, @Param('id') id: string) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    return this.candidates.forException(tenant.id, id);
  }
}
