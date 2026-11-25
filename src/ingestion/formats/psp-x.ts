import type { Readable } from 'node:stream';
import { sha256 } from '../../core/hash.js';
import { parseMoneyMinor } from '../../core/money.js';
import { readCsv } from './csv.js';
import { karachiDateOf } from './dates.js';
import type { ParseResult, RowError } from './types.js';

type Column = (typeof COLUMNS)[number];

const COLUMNS = [
  'id',
  'type',
  'order_reference',
  'amount',
  'fee',
  'net',
  'currency',
  'available_on_utc',
] as const;

/**
 * psp_x: a balance-transaction export. Charges are matched; payouts are totals of other
 * lines and are skipped; refunds are reported, because storing them as positive lines
 * would let them match an order as if they were payments.
 */
export async function* parsePspX(input: Readable): AsyncGenerator<ParseResult> {
  for await (const item of readCsv(input, { source: 'psp_x', columns: COLUMNS })) {
    if (item.kind === 'malformed') {
      yield {
        kind: 'error',
        error: { rowNumber: item.line, reason: 'malformed_row', details: item.details, raw: item.raw },
      };
      continue;
    }
    yield toResult(item.fields, item.record, item.line);
  }
}

function toResult(
  fields: Record<Column, string>,
  record: Record<string, string>,
  rowNumber: number,
): ParseResult {
  const fail = (reason: RowError['reason'], details: string): ParseResult => ({
    kind: 'error',
    error: { rowNumber, reason, details, raw: record },
  });

  const type = fields.type.toLowerCase();
  if (type === 'payout') return { kind: 'skip' };
  if (type === 'refund') return fail('unsupported_type', 'refunds are not reconciled yet');
  if (type !== 'charge') return fail('invalid_field', `type: "${fields.type}"`);

  if (!fields.id) return fail('missing_field', 'id is required');
  // First, because an amount's currency marker is checked against it.
  if (!/^[a-zA-Z]{3}$/.test(fields.currency)) return fail('invalid_field', `currency: "${fields.currency}"`);
  const currency = fields.currency.toUpperCase();

  const gross = parseMoneyMinor(fields.amount, currency);
  const fee = parseMoneyMinor(fields.fee, currency);
  const net = parseMoneyMinor(fields.net, currency);
  if (gross === null || gross <= 0n) return fail('invalid_amount', `amount: "${fields.amount}"`);
  if (fee === null || fee < 0n) return fail('invalid_amount', `fee: "${fields.fee}"`);
  if (net === null) return fail('invalid_amount', `net: "${fields.net}"`);
  if (net !== gross - fee) {
    return fail('arithmetic_mismatch', `net ${net} != amount ${gross} - fee ${fee} (minor units)`);
  }
  // A charge whose fee exceeds it pays nothing in; matched, it could not be posted.
  if (net < 0n) return fail('invalid_amount', `fee ${fields.fee} exceeds amount ${fields.amount}`);

  const valueDate = karachiDateOf(fields.available_on_utc);
  if (valueDate === null) return fail('invalid_date', `available_on_utc: "${fields.available_on_utc}"`);

  return {
    kind: 'row',
    row: {
      rowNumber,
      naturalKey: record.id,
      rowSha256: sha256(JSON.stringify(record)),
      reference: fields.order_reference.toUpperCase() || null,
      counterparty: 'psp_x',
      grossMinor: gross,
      feeMinor: fee,
      netMinor: net,
      currency,
      valueDate,
      raw: record,
    },
  };
}
