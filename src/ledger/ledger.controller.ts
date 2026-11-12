import { BadRequestException, Controller, Get, NotFoundException, Param, UseGuards } from '@nestjs/common';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { formatMinor } from '../core/money.js';
import { LedgerService } from './ledger.service.js';

const ACCOUNT_CODE = /^[a-z_]+(:[a-z0-9_]+)?$/;

@Controller('v1/ledger')
@UseGuards(ApiKeyGuard)
export class LedgerController {
  constructor(private readonly ledger: LedgerService) {}

  /** Derived from entries on every call: no cached balance to go stale. */
  @Get('accounts/:code/balance')
  async balance(@CurrentTenant() tenant: TenantContext, @Param('code') code: string) {
    if (!ACCOUNT_CODE.test(code)) throw new BadRequestException('invalid account code');
    const row = await this.ledger.balance(tenant.id, code);
    if (!row) throw new NotFoundException();
    return {
      code,
      currency: row.currency,
      debits: formatMinor(row.debit_minor),
      credits: formatMinor(row.credit_minor),
      balance: formatMinor(row.debit_minor - row.credit_minor), // debit-positive
    };
  }
}
