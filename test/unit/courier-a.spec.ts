import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { parseCourierA } from '../../src/ingestion/formats/courier-a.js';
import { FileFormatError, type ParseResult } from '../../src/ingestion/formats/types.js';

const SAMPLE = 'fixtures/formats/courier_a/sample.csv';

async function collect(input: Readable): Promise<ParseResult[]> {
  const out: ParseResult[] = [];
  for await (const r of parseCourierA(input)) out.push(r);
  return out;
}

describe('parseCourierA', () => {
  it('maps the sample to canonical rows, row errors and one skipped TOTAL line', async () => {
    const results = await collect(createReadStream(SAMPLE));

    expect(results.map((r) => r.kind)).toEqual(['row', 'row', 'row', 'error', 'error', 'error', 'skip']);

    const rows = results.flatMap((r) => (r.kind === 'row' ? [r.row] : []));
    expect(rows.map(({ raw: _raw, rowSha256: _sha, ...rest }) => rest)).toEqual([
      {
        rowNumber: 4,
        naturalKey: 'CPR-2026-001234|CA10293847',
        reference: 'ORD-55821',
        counterparty: 'courier_a',
        grossMinor: 345000n,
        feeMinor: 20880n,
        netMinor: 324120n,
        currency: 'PKR',
        valueDate: '2026-11-12',
      },
      {
        rowNumber: 5,
        naturalKey: 'CPR-2026-001234|CA10293848',
        reference: 'ORD-55822', // trimmed and upper-cased
        counterparty: 'courier_a',
        grossMinor: 120000n,
        feeMinor: 17400n,
        netMinor: 102600n,
        currency: 'PKR',
        valueDate: '2026-11-12',
      },
      {
        rowNumber: 6,
        naturalKey: 'CPR-2026-001234|CA10293849',
        reference: null, // blank Order Ref
        counterparty: 'courier_a',
        grossMinor: 200000n,
        feeMinor: 17400n,
        netMinor: 182600n,
        currency: 'PKR',
        valueDate: '2026-11-12',
      },
    ]);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.rowSha256))).toBe(true);

    const errors = results.flatMap((r) => (r.kind === 'error' ? [r.error] : []));
    expect(errors.map((e) => [e.rowNumber, e.reason])).toEqual([
      [7, 'invalid_amount'],
      [8, 'arithmetic_mismatch'],
      [9, 'invalid_date'],
    ]);
  });

  it('gives identical content the same row hash and changed content a different one', async () => {
    const header =
      't1\nt2\nCPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On\n';
    const line = (amount: string, net: string) =>
      `CPR-1,TRK-1,ORD-1,${amount},10,0,${net},01/11/2026,02/11/2026\n`;
    const hashOf = async (csv: string) => {
      const [r] = await collect(Readable.from([csv]));
      if (r.kind !== 'row') throw new Error(`expected a row, got ${r.kind}`);
      return r.row.rowSha256;
    };

    const a = await hashOf(header + line('100', '90'));
    expect(await hashOf(header + line(' 100 ', ' 90'))).toBe(a); // whitespace is trimmed
    expect(await hashOf(header + line('110', '100'))).not.toBe(a);
  });

  it('rejects a file whose header lacks required columns as a whole-file error', async () => {
    const csv = 't1\nt2\nCPR No,Tracking No,COD Amount\nCPR-1,TRK-1,100\n';
    await expect(collect(Readable.from([csv]))).rejects.toBeInstanceOf(FileFormatError);
    await expect(collect(Readable.from([csv]))).rejects.toThrow(/missing columns: Order Ref/);
  });

  it('turns broken CSV (unclosed quote) into a whole-file error', async () => {
    const csv =
      't1\nt2\nCPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On\n' +
      'CPR-1,"TRK-1,ORD-1,100,10,0,90,01/11/2026,02/11/2026\n';
    await expect(collect(Readable.from([csv]))).rejects.toBeInstanceOf(FileFormatError);
  });
});
