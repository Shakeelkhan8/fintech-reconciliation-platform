import ExcelJS from 'exceljs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCourierB } from '../../src/ingestion/formats/courier-b.js';
import { FileFormatError, type ParseResult } from '../../src/ingestion/formats/types.js';
import { checkZipLimits } from '../../src/ingestion/formats/zip-limits.js';

const SAMPLE = 'fixtures/formats/courier_b/sample.xlsx';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'courier-b-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function collect(path: string): Promise<ParseResult[]> {
  const results: ParseResult[] = [];
  for await (const result of parseCourierB(path)) results.push(result);
  return results;
}

async function writeWorkbook(name: string, sheetName: string, rows: unknown[][]): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  for (const row of rows) sheet.addRow(row);
  const path = join(dir, name);
  await workbook.xlsx.writeFile(path);
  return path;
}

describe('parseCourierB', () => {
  it('reads number, text, rich-text and date cells, keeps returns and reports bad rows', async () => {
    const results = await collect(SAMPLE);

    const rows = results.flatMap((r) => (r.kind === 'row' ? [r.row] : []));
    expect(
      rows.map((r) => [
        r.rowNumber,
        r.naturalKey,
        r.reference,
        r.grossMinor,
        r.feeMinor,
        r.netMinor,
        r.valueDate,
      ]),
    ).toEqual([
      [2, 'PB-7781|88120045', 'ORD-55822', 215000n, 15000n, 200000n, '2026-11-12'],
      [3, 'PB-7781|00012345', 'ORD-55830', 100050n, 0n, 100050n, '2026-11-12'], // leading zeros kept
      [4, 'PB-7781|88120047', null, 0n, 18000n, -18000n, '2026-11-12'], // returned parcel
      [8, 'PB-7781|88120051', 'ORD-55835', 30000n, 0n, 30000n, '2026-11-12'], // rich text
    ]);
    expect(rows.every((r) => r.counterparty === 'courier_b' && r.currency === 'PKR')).toBe(true);

    const errors = results.flatMap((r) => (r.kind === 'error' ? [r.error] : []));
    expect(errors.map((e) => [e.rowNumber, e.reason])).toEqual([
      [5, 'invalid_field'], // Status "Lost"
      [6, 'arithmetic_mismatch'],
      [7, 'invalid_date'],
    ]);
  });

  it('fails the whole file when the Payout sheet or a column is missing', async () => {
    const otherSheet = await writeWorkbook('other-sheet.xlsx', 'Sheet1', [['Payout ID']]);
    await expect(collect(otherSheet)).rejects.toThrow(/sheet "Payout" not found/);

    const missingColumn = await writeWorkbook('missing-column.xlsx', 'Payout', [
      ['Payout ID', 'Consignment #'],
    ]);
    await expect(collect(missingColumn)).rejects.toThrow(/missing columns: Customer Ref/);
  });

  it('fails the whole file when it is not an xlsx at all', async () => {
    const path = join(dir, 'not-a-zip.xlsx');
    await writeFile(path, 'Payout ID,Consignment #\nPB-1,1\n');
    await expect(collect(path)).rejects.toBeInstanceOf(FileFormatError);
  });
});

describe('checkZipLimits', () => {
  it('accepts a normal workbook and rejects one that unzips past the byte limit', async () => {
    await expect(checkZipLimits(SAMPLE)).resolves.toBeUndefined();
    await expect(checkZipLimits(SAMPLE, { maxEntries: 1_000, maxUnzippedBytes: 1_024 })).rejects.toThrow(
      /unzips to more than 1024 bytes/,
    );
  });

  it('rejects a workbook with too many entries', async () => {
    await expect(checkZipLimits(SAMPLE, { maxEntries: 2, maxUnzippedBytes: 10_000_000 })).rejects.toThrow(
      /more than 2 entries/,
    );
  });
});
