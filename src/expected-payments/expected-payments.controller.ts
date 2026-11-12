import { BadRequestException, Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { parseMoneyMinor } from '../core/money.js';
import { ExpectedPaymentsService, type NewExpectedPayment } from './expected-payments.service.js';

const item = z.object({
  order_ref: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .transform((s) => s.toUpperCase()),
  counterparty: z.enum(['courier_a', 'courier_b', 'psp_x']),
  amount: z.string().max(32), // decimal string, never a JSON number
  currency: z.string().regex(/^[A-Z]{3}$/),
  expected_date: z.iso.date(),
});
const body = z.object({ items: z.array(item).min(1).max(1000) });

@Controller('v1/expected-payments')
@UseGuards(ApiKeyGuard)
export class ExpectedPaymentsController {
  constructor(private readonly service: ExpectedPaymentsService) {}

  @Post()
  @HttpCode(200)
  async create(@CurrentTenant() tenant: TenantContext, @Body() raw: unknown) {
    const parsed = body.safeParse(raw);
    if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));

    const items: NewExpectedPayment[] = parsed.data.items.map((i, index) => {
      const amountMinor = parseMoneyMinor(i.amount);
      if (amountMinor === null || amountMinor <= 0n) {
        throw new BadRequestException(`items[${index}].amount must be a positive decimal string`);
      }
      if (i.currency !== tenant.currency) {
        throw new BadRequestException(
          `items[${index}].currency must be ${tenant.currency} (single-currency tenant)`,
        );
      }
      return {
        orderRef: i.order_ref,
        counterparty: i.counterparty,
        amountMinor,
        currency: i.currency,
        expectedDate: i.expected_date,
      };
    });

    return this.service.create(tenant, items);
  }
}
