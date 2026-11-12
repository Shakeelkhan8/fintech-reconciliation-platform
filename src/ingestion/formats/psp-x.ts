import type { Readable } from 'node:stream';
import { sha256 } from '../../core/hash.js';
import { parseMoneyMinor } from '../../core/money.js';
import { readCsv } from './csv.js';
import { karachiDateOf } from './dates.js';
import type { ParseResult, RowError } from './types.js';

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
  for await (const { record, line } of readCsv(input, { source: 'psp_x', columns: COLUMNS, headerLine: 1 })) {
    yield toResult(record, line);
  }
}

function toResult(record: Record<string, string>, rowNumber: number): ParseResult {
  const fail = (reason: RowError['reason'], details: string): ParseResult => ({
    kind: 'error',
    error: { rowNumber, reason, details, raw: record },
  });

  const type = record.type.toLowerCase();
  if (type === 'payout') return { kind: 'skip' };
  if (type === 'refund') return fail('unsupported_type', 'refunds are not reconciled yet');
  if (type !== 'charge') return fail('invalid_field', `type: "${record.type}"`);

  if (!record.id) return fail('missing_field', 'id is required');

  const gross = parseMoneyMinor(record.amount);
  const fee = parseMoneyMinor(record.fee);
  const net = parseMoneyMinor(record.net);
  if (gross === null || gross <= 0n) return fail('invalid_amount', `amount: "${record.amount}"`);
  if (fee === null || fee < 0n) return fail('invalid_amount', `fee: "${record.fee}"`);
  if (net === null) return fail('invalid_amount', `net: "${record.net}"`);
  if (net !== gross - fee) {
    return fail('arithmetic_mismatch', `net ${net} != amount ${gross} - fee ${fee} (minor units)`);
  }

  if (!/^[a-zA-Z]{3}$/.test(record.currency)) return fail('invalid_field', `currency: "${record.currency}"`);

  const valueDate = karachiDateOf(record.available_on_utc);
  if (valueDate === null) return fail('invalid_date', `available_on_utc: "${record.available_on_utc}"`);

  return {
    kind: 'row',
    row: {
      rowNumber,
      naturalKey: record.id,
      rowSha256: sha256(JSON.stringify(record)),
      reference: record.order_reference.toUpperCase() || null,
      counterparty: 'psp_x',
      grossMinor: gross,
      feeMinor: fee,
      netMinor: net,
      currency: record.currency.toUpperCase(),
      valueDate,
      raw: record,
    },
  };
}
