import ExcelJS from 'exceljs';
import { sha256 } from '../../core/hash.js';
import { parseMoneyMinor } from '../../core/money.js';
import { HEADER_SEARCH_LINES } from './csv.js';
import { parseIsoDate } from './dates.js';
import { FileFormatError, type ParseResult, type RowError } from './types.js';
import { checkZipLimits } from './zip-limits.js';

const SHEET = 'Payout';
const COLUMNS = [
  'Payout ID',
  'Consignment #',
  'Customer Ref',
  'Status',
  'Collected Amount',
  'Service Fee',
  'Payout Amount',
  'Payment Date',
] as const;

/**
 * courier_b: xlsx, sheet "Payout", header in row 1. Loaded into memory because exceljs's
 * streaming reader crashes when a sheet comes before workbook.xml in the zip;
 * checkZipLimits caps the unzipped size first.
 */
export async function* parseCourierB(path: string): AsyncGenerator<ParseResult> {
  await checkZipLimits(path);

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.readFile(path);
  } catch (err) {
    throw new FileFormatError(`courier_b: could not read xlsx: ${(err as Error).message}`);
  }

  const sheet = workbook.getWorksheet(SHEET);
  if (!sheet) throw new FileFormatError(`courier_b: sheet "${SHEET}" not found`);

  // The header is the first of the first rows with every column, ignoring case and spacing.
  let headerRow = 0;
  let position: number[] = [];
  let closest: readonly string[] = COLUMNS;
  for (let number = 1; number <= Math.min(sheet.rowCount, HEADER_SEARCH_LINES) && !headerRow; number++) {
    const names = rowCells(sheet.getRow(number)).map(normalize);
    const found = COLUMNS.map((c) => names.indexOf(normalize(c)));
    const missing = COLUMNS.filter((_, i) => found[i] === -1);
    if (missing.length > 0 && missing.length < closest.length) closest = missing;
    if (missing.length === 0) {
      const twice = COLUMNS.find((c, i) => names.indexOf(normalize(c), found[i] + 1) !== -1);
      if (twice) throw new FileFormatError(`courier_b: column "${twice}" appears twice in the header`);
      headerRow = number;
      position = found;
    }
  }
  if (!headerRow) {
    throw new FileFormatError(
      `courier_b: missing columns: ${closest.join(', ')} (no header row among the first ${HEADER_SEARCH_LINES})`,
    );
  }

  for (let number = headerRow + 1; number <= sheet.rowCount; number++) {
    const cells = rowCells(sheet.getRow(number));
    if (cells.every((c) => c === '')) continue;
    // Keyed by the canonical names, as before, so a re-upload keeps every row's hash.
    const record = Object.fromEntries(COLUMNS.map((c, i) => [c, cells[position[i]] ?? '']));
    yield toResult(record, number);
  }
}

const normalize = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase();

function rowCells(row: ExcelJS.Row): string[] {
  return (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
}

function toResult(record: Record<string, string>, rowNumber: number): ParseResult {
  const fail = (reason: RowError['reason'], details: string): ParseResult => ({
    kind: 'error',
    error: { rowNumber, reason, details, raw: record },
  });

  const payoutId = record['Payout ID'];
  const consignment = record['Consignment #'];
  if (!payoutId || !consignment) return fail('missing_field', 'Payout ID and Consignment # are required');
  if (!/^\d+$/.test(consignment)) return fail('invalid_field', `Consignment #: "${consignment}"`);

  const status = record.Status.toLowerCase();
  if (status !== 'delivered' && status !== 'returned') {
    return fail('invalid_field', `Status: "${record.Status}"`);
  }

  const gross = parseMoneyMinor(record['Collected Amount'], 'PKR');
  const fee = parseMoneyMinor(record['Service Fee'], 'PKR');
  const net = parseMoneyMinor(record['Payout Amount'], 'PKR');
  if (gross === null || gross < 0n) {
    return fail('invalid_amount', `Collected Amount: "${record['Collected Amount']}"`);
  }
  if (fee === null || fee < 0n) return fail('invalid_amount', `Service Fee: "${record['Service Fee']}"`);
  if (net === null) return fail('invalid_amount', `Payout Amount: "${record['Payout Amount']}"`);
  if (net !== gross - fee) {
    return fail(
      'arithmetic_mismatch',
      `Payout Amount ${net} != Collected ${gross} - Service Fee ${fee} (minor units)`,
    );
  }

  // A delivered parcel pays out; only a returned one may cost more than it collected (RTO).
  if (status === 'delivered' && net < 0n) {
    return fail(
      'invalid_amount',
      `Service Fee ${record['Service Fee']} exceeds Collected Amount on a delivered parcel`,
    );
  }

  const valueDate = parseIsoDate(record['Payment Date']);
  if (valueDate === null) return fail('invalid_date', `Payment Date: "${record['Payment Date']}"`);

  return {
    kind: 'row',
    row: {
      rowNumber,
      naturalKey: `${payoutId}|${consignment}`,
      rowSha256: sha256(JSON.stringify(record)),
      reference: record['Customer Ref'].toUpperCase() || null,
      counterparty: 'courier_b',
      grossMinor: gross,
      feeMinor: fee,
      netMinor: net,
      currency: 'PKR',
      valueDate,
      raw: record,
    },
  };
}

/** Every cell as trimmed text. Date cells become YYYY-MM-DD; numbers keep their exact digits. */
function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return value.trim();
  if ('richText' in value) {
    return value.richText
      .map((part) => part.text)
      .join('')
      .trim();
  }
  if ('result' in value) return cellText(value.result as ExcelJS.CellValue);
  if ('text' in value) return String(value.text).trim();
  return '';
}
