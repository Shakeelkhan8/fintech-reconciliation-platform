import type { Readable } from 'node:stream';
import { sha256 } from '../../core/hash.js';
import { parseMoneyMinor } from '../../core/money.js';
import { readCsv } from './csv.js';
import { parseDmy } from './dates.js';
import type { ParseResult, RowError } from './types.js';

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

/** courier_a: CSV with a BOM and two title lines before the header. The TOTAL row is skipped. */
export async function* parseCourierA(input: Readable): AsyncGenerator<ParseResult> {
  for await (const { record, line } of readCsv(input, {
    source: 'courier_a',
    columns: COLUMNS,
    headerLine: 3,
  })) {
    if (record['CPR No'].toUpperCase() === 'TOTAL') {
      yield { kind: 'skip' };
      continue;
    }
    yield toResult(record, line);
  }
}

function toResult(record: Record<string, string>, rowNumber: number): ParseResult {
  const fail = (reason: RowError['reason'], details: string): ParseResult => ({
    kind: 'error',
    error: { rowNumber, reason, details, raw: record },
  });

  const cpr = record['CPR No'];
  const tracking = record['Tracking No'];
  if (!cpr || !tracking) return fail('missing_field', 'CPR No and Tracking No are required');

  const amounts = new Map<string, bigint>();
  for (const column of ['COD Amount', 'Delivery Charges', 'GST', 'Net Payable']) {
    const value = parseMoneyMinor(record[column]);
    if (value === null || value < 0n) return fail('invalid_amount', `${column}: "${record[column]}"`);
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

  if (parseDmy(record['Delivered On']) === null) {
    return fail('invalid_date', `Delivered On: "${record['Delivered On']}"`);
  }
  const valueDate = parseDmy(record['Remitted On']);
  if (valueDate === null) return fail('invalid_date', `Remitted On: "${record['Remitted On']}"`);

  return {
    kind: 'row',
    row: {
      rowNumber,
      naturalKey: `${cpr}|${tracking}`,
      rowSha256: sha256(JSON.stringify(record)),
      reference: record['Order Ref'].toUpperCase() || null,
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
