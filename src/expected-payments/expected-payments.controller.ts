import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { parseMoneyMinor } from '../core/money.js';
import { readCsv } from '../ingestion/formats/csv.js';
import { FileFormatError } from '../ingestion/formats/types.js';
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

// One request is one all-or-nothing transaction, so the file is read into memory and capped.
const CSV_MAX_BYTES = 2 * 1024 * 1024;
const CSV_MAX_ROWS = 5000;
const CSV_COLUMNS = ['order_ref', 'counterparty', 'amount', 'currency', 'expected_date'] as const;

/** The checks zod cannot do alone. Returns an error message or the item. */
function toPayment(
  i: z.infer<typeof item>,
  tenant: TenantContext,
  { currencyMarkers = false } = {},
): NewExpectedPayment | string {
  // A spreadsheet may write "Rs 1,200"; the API takes plain decimal strings only.
  const amountMinor = parseMoneyMinor(i.amount, currencyMarkers ? i.currency : undefined);
  if (amountMinor === null || amountMinor <= 0n) return 'amount must be a positive decimal string';
  if (i.currency !== tenant.currency) return `currency must be ${tenant.currency} (single-currency tenant)`;
  return {
    orderRef: i.order_ref,
    counterparty: i.counterparty,
    amountMinor,
    currency: i.currency,
    expectedDate: i.expected_date,
  };
}

/** The same order twice in one request would otherwise look like a conflict with stored data. */
function rejectDuplicates(items: NewExpectedPayment[], label: (index: number) => string): void {
  const seen = new Map<string, number>();
  items.forEach((p, index) => {
    const key = `${p.counterparty}|${p.orderRef}`;
    const first = seen.get(key);
    if (first !== undefined) {
      throw new BadRequestException(
        `${label(index)} repeats ${p.counterparty} order ${p.orderRef} from ${label(first)}`,
      );
    }
    seen.set(key, index);
  });
}

@Controller('v1/expected-payments')
@UseGuards(ApiKeyGuard)
export class ExpectedPaymentsController {
  constructor(private readonly service: ExpectedPaymentsService) {}

  @Post()
  @HttpCode(200)
  async create(@CurrentTenant() tenant: TenantContext, @Body() raw: unknown) {
    const parsed = body.safeParse(raw);
    if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));

    const items = parsed.data.items.map((i, index) => {
      const result = toPayment(i, tenant);
      if (typeof result === 'string') throw new BadRequestException(`items[${index}].${result}`);
      return result;
    });
    rejectDuplicates(items, (index) => `items[${index}]`);
    return this.service.create(tenant, items);
  }

  /** Same columns and rules as the JSON items. Any invalid row rejects the whole file. */
  @Post('csv')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: CSV_MAX_BYTES, files: 1, fields: 0 } }))
  async createFromCsv(
    @CurrentTenant() tenant: TenantContext,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    if (!file) throw new BadRequestException('file is required');

    const items: NewExpectedPayment[] = [];
    const lines: number[] = [];
    const errors: string[] = [];
    try {
      for await (const row of readCsv(Readable.from(file.buffer), {
        source: 'expected payments',
        columns: CSV_COLUMNS,
      })) {
        if (items.length + errors.length === CSV_MAX_ROWS) {
          throw new BadRequestException(`more than ${CSV_MAX_ROWS} rows; split the file`);
        }
        const { line } = row;
        if (row.kind === 'malformed') {
          errors.push(`line ${line}: ${row.details}`);
          continue;
        }
        const parsed = item.safeParse(row.fields);
        const result = parsed.success
          ? toPayment(parsed.data, tenant, { currencyMarkers: true })
          : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
        if (typeof result === 'string') {
          errors.push(`line ${line}: ${result}`);
        } else {
          items.push(result);
          lines.push(line);
        }
      }
    } catch (err) {
      if (err instanceof FileFormatError) throw new BadRequestException(err.message);
      throw err;
    }

    if (errors.length > 0) {
      throw new BadRequestException({
        message: `${errors.length} invalid row(s); nothing was stored`,
        errors: errors.slice(0, 20),
      });
    }
    if (items.length === 0) throw new BadRequestException('file has no rows');
    rejectDuplicates(items, (index) => `line ${lines[index]}`);
    return this.service.create(tenant, items);
  }
}
