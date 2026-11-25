import type { Readable } from 'node:stream';
import { sha256 } from '../../core/hash.js';
import { parseMoneyMinor } from '../../core/money.js';
import { readCsv } from './csv.js';
import { parseDmy } from './dates.js';
import type { ParseResult, RowError } from './types.js';

type Column = (typeof COLUMNS)[number];

const COLUMNS = [
  'CPR No',
  'Tracking No',
  'Order Ref',
  'COD Amount',
  'Delivery Charges',
  'GST',
  'Net Payable',
  'Delivered On',
  'Remitted On',
] as const;

/** courier_a: CSV with a BOM and title lines before the header, in PKR. The TOTAL row is skipped. */
export async function* parseCourierA(input: Readable): AsyncGenerator<ParseResult> {
  for await (const item of readCsv(input, { source: 'courier_a', columns: COLUMNS })) {
    if (item.kind === 'malformed') {
      yield {
        kind: 'error',
        error: { rowNumber: item.line, reason: 'malformed_row', details: item.details, raw: item.raw },
      };
      continue;
    }
    if (item.fields['CPR No'].toUpperCase() === 'TOTAL') {
      yield { kind: 'skip' };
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

  const cpr = fields['CPR No'];
  const tracking = fields['Tracking No'];
  if (!cpr || !tracking) return fail('missing_field', 'CPR No and Tracking No are required');

  const amounts = new Map<string, bigint>();
  for (const column of ['COD Amount', 'Delivery Charges', 'GST', 'Net Payable'] as const) {
    const value = parseMoneyMinor(fields[column], 'PKR');
    if (value === null || value < 0n) return fail('invalid_amount', `${column}: "${fields[column]}"`);
    amounts.set(column, value);
  }
  const gross = amounts.get('COD Amount')!;
  const fee = amounts.get('Delivery Charges')! + amounts.get('GST')!;
  const net = amounts.get('Net Payable')!;
  if (net !== gross - fee) {
    return fail(
      'arithmetic_mismatch',
      `Net Payable ${net} != COD Amount ${gross} - charges ${fee} (minor units)`,
    );
  }

  if (parseDmy(fields['Delivered On']) === null) {
    return fail('invalid_date', `Delivered On: "${fields['Delivered On']}"`);
  }
  const valueDate = parseDmy(fields['Remitted On']);
  if (valueDate === null) return fail('invalid_date', `Remitted On: "${fields['Remitted On']}"`);

  return {
    kind: 'row',
    row: {
      rowNumber,
      naturalKey: `${cpr}|${tracking}`,
      rowSha256: sha256(JSON.stringify(record)),
      reference: fields['Order Ref'].toUpperCase() || null,
      counterparty: 'courier_a',
      grossMinor: gross,
      feeMinor: fee,
      netMinor: net,
      currency: 'PKR',
      valueDate,
      raw: record,
    },
  };
}
