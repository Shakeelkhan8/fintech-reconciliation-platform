import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { parsePspX } from '../../src/ingestion/formats/psp-x.js';
import { FileFormatError, type ParseResult } from '../../src/ingestion/formats/types.js';

async function collect(input: Readable): Promise<ParseResult[]> {
  const results: ParseResult[] = [];
  for await (const result of parsePspX(input)) results.push(result);
  return results;
}

describe('parsePspX', () => {
  it('parses charges, skips payouts and reports refunds and bad rows', async () => {
    const results = await collect(createReadStream('fixtures/formats/psp_x/sample.csv'));

    expect(results.map((r) => r.kind)).toEqual(['row', 'row', 'error', 'skip', 'error', 'error']);

    const rows = results.flatMap((r) => (r.kind === 'row' ? [r.row] : []));
    expect(rows.map(({ raw: _raw, rowSha256: _sha, ...rest }) => rest)).toEqual([
      {
        rowNumber: 2,
        naturalKey: 'btx_001',
        reference: 'ORD-55900',
        counterparty: 'psp_x',
        grossMinor: 500000n,
        feeMinor: 14500n,
        netMinor: 485500n,
        currency: 'PKR',
        valueDate: '2026-11-11', // 19:30 UTC is already the next day in Karachi
      },
      {
        rowNumber: 3,
        naturalKey: 'btx_002',
        reference: null,
        counterparty: 'psp_x',
        grossMinor: 250000n,
        feeMinor: 7250n,
        netMinor: 242750n,
        currency: 'PKR',
        valueDate: '2026-11-10',
      },
    ]);

    const errors = results.flatMap((r) => (r.kind === 'error' ? [r.error] : []));
    expect(errors.map((e) => [e.rowNumber, e.reason])).toEqual([
      [4, 'unsupported_type'],
      [6, 'arithmetic_mismatch'],
      [7, 'invalid_date'],
    ]);
  });

  it('rejects a file without the expected header', async () => {
    const csv = 'id,type,amount\nbtx_1,charge,10.00\n';
    await expect(collect(Readable.from([csv]))).rejects.toBeInstanceOf(FileFormatError);
  });

  it('rejects an unknown type and a bad currency as row errors', async () => {
    const csv =
      'id,type,order_reference,amount,fee,net,currency,available_on_utc\n' +
      'btx_1,chargeback,ORD-1,10.00,0,10.00,pkr,2026-11-10T00:00:00Z\n' +
      'btx_2,charge,ORD-2,10.00,0,10.00,rupees,2026-11-10T00:00:00Z\n';
    const results = await collect(Readable.from([csv]));
    expect(results.map((r) => (r.kind === 'error' ? r.error.reason : r.kind))).toEqual([
      'invalid_field',
      'invalid_field',
    ]);
  });
});
