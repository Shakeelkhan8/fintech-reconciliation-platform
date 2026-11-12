import type { Readable } from 'node:stream';
import { CsvError, parse } from 'csv-parse';
import { sha256 } from '../../core/hash.js';
import { parseDmy } from './dates.js';
import { parseMoneyMinor } from '../../core/money.js';
import { FileFormatError, type ParseResult, type RowError } from './types.js';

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

type Column = (typeof COLUMNS)[number];
type SourceRecord = Record<Column, string>;

/**
 * courier_a: CSV with a UTF-8 BOM, two title lines, then the header (docs/formats.md).
 * A final "TOTAL" row is skipped, not rejected.
 */
export async function* parseCourierA(input: Readable): AsyncGenerator<ParseResult> {
  const csv = input.pipe(
    parse({
      bom: true,
      from_line: 3,
      columns: (header: string[]) => {
        const missing = COLUMNS.filter((c) => !header.includes(c));
        if (missing.length > 0) {
          throw new FileFormatError(`courier_a: missing columns: ${missing.join(', ')}`);
        }
        return header;
      },
      trim: true,
      skip_empty_lines: true,
      info: true,
    }),
  );

  try {
    for await (const { record, info } of csv as AsyncIterable<{
      record: SourceRecord;
      info: { lines: number };
    }>) {
      if (record['CPR No'].toUpperCase() === 'TOTAL') {
        yield { kind: 'skip' };
        continue;
      }
      yield toResult(record, info.lines);
    }
  } catch (err) {
    if (err instanceof FileFormatError) throw err;
    if (err instanceof CsvError) throw new FileFormatError(`courier_a: ${err.message}`);
    throw err;
  }
}

function toResult(record: SourceRecord, rowNumber: number): ParseResult {
  const fail = (reason: RowError['reason'], details: string): ParseResult => ({
    kind: 'error',
    error: { rowNumber, reason, details, raw: record },
  });

  const cpr = record['CPR No'];
  const tracking = record['Tracking No'];
  if (!cpr || !tracking) return fail('missing_field', 'CPR No and Tracking No are required');

  const amounts: Partial<Record<Column, bigint>> = {};
  for (const col of ['COD Amount', 'Delivery Charges', 'GST', 'Net Payable'] as const) {
    const value = parseMoneyMinor(record[col]);
    if (value === null || value < 0n) return fail('invalid_amount', `${col}: "${record[col]}"`);
    amounts[col] = value;
  }
  const gross = amounts['COD Amount']!;
  const fee = amounts['Delivery Charges']! + amounts['GST']!;
  const net = amounts['Net Payable']!;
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

  const reference = record['Order Ref'].toUpperCase() || null;
  return {
    kind: 'row',
    row: {
      rowNumber,
      naturalKey: `${cpr}|${tracking}`,
      rowSha256: sha256(JSON.stringify(record)),
      reference,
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
