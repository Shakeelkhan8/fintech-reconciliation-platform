// Real-world statements are messy. For every case below the rule is the same: the row is read
// to exactly the right values, or rejected with a clear reason, or (only when the file can't be
// read at all) the whole file fails. A row is never stored with a guessed value.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import ExcelJS from 'exceljs';
import { sha256 } from '../../src/core/hash.js';
import { parseMoneyMinor } from '../../src/core/money.js';
import { parseCourierA } from '../../src/ingestion/formats/courier-a.js';
import { parseCourierB } from '../../src/ingestion/formats/courier-b.js';
import { parsePspX } from '../../src/ingestion/formats/psp-x.js';
import { FileFormatError, type ParseResult } from '../../src/ingestion/formats/types.js';

type Outcome =
  | { gross: string; fee: string; net: string; date: string; ref?: string | null; currency?: string }
  | { error: string }
  | 'skip';

async function collect(gen: AsyncGenerator<ParseResult>): Promise<ParseResult[]> {
  const out: ParseResult[] = [];
  for await (const r of gen) out.push(r);
  return out;
}

const major = (minor: bigint) => (Number(minor) / 100).toFixed(2);
function outcome(r: ParseResult): Outcome {
  if (r.kind === 'skip') return 'skip';
  if (r.kind === 'error') return { error: r.error.reason };
  return {
    gross: major(r.row.grossMinor),
    fee: major(r.row.feeMinor),
    net: major(r.row.netMinor),
    date: r.row.valueDate,
    ref: r.row.reference,
    currency: r.row.currency,
  };
}

// ---------------------------------------------------------------------------------------------
// courier_a (CSV, PKR, DD/MM/YYYY)

const A_HEADER =
  'CPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On';
const aFile = (
  rows: string[],
  { titles = ['Courier A statement', 'Merchant: Demo'], header = A_HEADER } = {},
) => [...titles, header, ...rows].join('\n') + '\n';
const parseA = (text: string | Buffer) => collect(parseCourierA(Readable.from([text])));
const row = (cod: string, charges: string, gst: string, net: string, dates = '01/11/2026,02/11/2026') =>
  `C1,T1,ORD-1,${cod},${charges},${gst},${net},${dates}`;
const BASE = {
  gross: '100.00',
  fee: '10.00',
  net: '90.00',
  date: '2026-11-02',
  ref: 'ORD-1',
  currency: 'PKR',
};

describe('courier_a: messy rows', () => {
  it.each<[string, string, Outcome]>([
    ['plain', row('100', '10', '0', '90'), BASE],
    [
      'thousands grouping',
      row('"1,200.50"', '10', '0', '"1,190.50"'),
      { ...BASE, gross: '1200.50', net: '1190.50' },
    ],
    [
      'lakh grouping',
      row('"1,20,000"', '100', '0', '"1,19,900"'),
      { ...BASE, gross: '120000.00', fee: '100.00', net: '119900.00' },
    ],
    ['Rs and PKR markers', row('Rs 100', 'Rs.10', 'PKR 0', '90 PKR'), BASE],
    ['rupee sign', row('₨100', '₨10', '0', '₨90'), BASE],
    ['non-breaking spaces around amounts', row(' 100 ', '10', '0', '90'), BASE],
    ['one-digit day and month', row('100', '10', '0', '90', '1/11/2026,2/11/2026'), BASE],
    ['trailing comma', `${row('100', '10', '0', '90')},`, BASE],
    ['lowercase reference', 'C1,T1, ord-1 ,100,10,0,90,01/11/2026,02/11/2026', BASE],
    [
      'comma inside a quoted reference',
      'C1,T1,"ORD,1",100,10,0,90,01/11/2026,02/11/2026',
      { ...BASE, ref: 'ORD,1' },
    ],
    ['no reference', 'C1,T1,,100,10,0,90,01/11/2026,02/11/2026', { ...BASE, ref: null }],
    [
      'fees equal to the amount (net 0)',
      row('150', '150', '0', '0'),
      { ...BASE, gross: '150.00', fee: '150.00', net: '0.00' },
    ],
    ['dollar sign on a PKR statement', row('$100', '10', '0', '90'), { error: 'invalid_amount' }],
    ['another currency code', row('100 USD', '10', '0', '90'), { error: 'invalid_amount' }],
    ['parentheses', row('100', '(10)', '0', '90'), { error: 'invalid_amount' }],
    ['scientific notation', row('1.2E+3', '10', '0', '1190'), { error: 'invalid_amount' }],
    ['three decimals', row('100.005', '10', '0', '90.005'), { error: 'invalid_amount' }],
    ['European decimal comma', row('"100,50"', '10', '0', '"90,50"'), { error: 'invalid_amount' }],
    ['space as thousands separator', row('1 200', '10', '0', '1 190'), { error: 'invalid_amount' }],
    ['broken grouping', row('"1,2000"', '10', '0', '1990'), { error: 'invalid_amount' }],
    ['broken lakh grouping', row('"12,34,56"', '10', '0', '123446'), { error: 'invalid_amount' }],
    ['blank charges (never read as 0)', row('100', '', '0', '100'), { error: 'invalid_amount' }],
    ['dash for charges', row('100', '-', '0', '100'), { error: 'invalid_amount' }],
    ['blank amount', row('', '10', '0', '90'), { error: 'invalid_amount' }],
    ['text amount', row('N/A', '10', '0', '90'), { error: 'invalid_amount' }],
    ['negative net', row('100', '110', '0', '-10'), { error: 'invalid_amount' }],
    ['net that does not add up', row('100', '10', '0', '95'), { error: 'arithmetic_mismatch' }],
    [
      'missing CPR',
      'X,T1,ORD-1,100,10,0,90,01/11/2026,02/11/2026'.replace('X', ''),
      { error: 'missing_field' },
    ],
    ['missing tracking number', 'C1,,ORD-1,100,10,0,90,01/11/2026,02/11/2026', { error: 'missing_field' }],
    ['impossible date', row('100', '10', '0', '90', '01/11/2026,31/02/2026'), { error: 'invalid_date' }],
    [
      'ISO date in a DD/MM column',
      row('100', '10', '0', '90', '01/11/2026,2026-11-02'),
      { error: 'invalid_date' },
    ],
    ['two-digit year', row('100', '10', '0', '90', '01/11/2026,02/11/26'), { error: 'invalid_date' }],
    ['blank date', row('100', '10', '0', '90', '01/11/2026,'), { error: 'invalid_date' }],
    [
      'month-first date that is impossible as DD/MM',
      row('100', '10', '0', '90', '01/11/2026,11/25/2026'),
      { error: 'invalid_date' },
    ],
    ['a cell missing', 'C1,T1,ORD-1,100,10,0,90,02/11/2026', { error: 'malformed_row' }],
    ['an extra non-empty cell', `${row('100', '10', '0', '90')},note`, { error: 'malformed_row' }],
    ['TOTAL row', 'TOTAL,,,100,10,0,90,,', 'skip'],
    [
      'Grand Total row (not guessed to be a total)',
      'Grand Total,,,100,10,0,90,,',
      { error: 'missing_field' },
    ],
    ['the header repeated mid-file', A_HEADER, { error: 'invalid_amount' }],
  ])('%s', async (_name, line, expected) => {
    const [result] = await parseA(aFile([line]));
    expect(outcome(result)).toEqual(expected);
  });

  it('a bad row is reported and the rows after it are still read', async () => {
    const results = await parseA(
      aFile([
        'C1,T1,ORD-1,100,10,0,90,02/11/2026',
        row('100', '10', '0', '90'),
        'C2,T2,ORD-2,50,5,0,45,01/11/2026,02/11/2026',
      ]),
    );
    expect(results.map(outcome)).toEqual([
      { error: 'malformed_row' },
      BASE,
      { ...BASE, gross: '50.00', fee: '5.00', net: '45.00', ref: 'ORD-2' },
    ]);
    expect(
      results.map((r) => (r.kind === 'row' ? r.row.rowNumber : r.kind === 'error' ? r.error.rowNumber : 0)),
    ).toEqual([4, 5, 6]);
  });

  it('a malformed row keeps every cell it had, for the person who fixes it', async () => {
    const [result] = await parseA(aFile(['C1,T1,ORD-1,100,10,0,90,02/11/2026,x,y']));
    expect(result).toMatchObject({
      kind: 'error',
      error: {
        reason: 'malformed_row',
        details: '10 cells, the header has 9',
        raw: { 'CPR No': 'C1', 'column 10': 'y' },
      },
    });
  });
});

describe('courier_a: messy files', () => {
  const good = row('100', '10', '0', '90');

  it.each<[string, string | Buffer]>([
    ['Windows line endings', aFile([good]).replaceAll('\n', '\r\n')],
    ['a byte order mark', `﻿${aFile([good])}`],
    ['no title lines', aFile([good], { titles: [] })],
    ['one title line', aFile([good], { titles: ['Courier A'] })],
    ['nine title lines', aFile([good], { titles: Array.from({ length: 9 }, (_, i) => `title ${i}`) })],
    ['blank lines around rows', aFile(['', good, '', ''])],
    [
      'header in another case and spacing',
      aFile([good], { header: A_HEADER.toLowerCase().replaceAll(',', ' ,  ') }),
    ],
    [
      'columns in another order, plus extra columns',
      aFile(['note,T1,C1,ORD-1,100,10,0,90,01/11/2026,02/11/2026,x'], {
        header:
          'Remarks,Tracking No,CPR No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On,Branch',
      }),
    ],
  ])('reads the row from a file with %s', async (_name, text) => {
    const results = await parseA(text);
    expect(results.map(outcome)).toEqual([BASE]);
  });

  it.each<[string, string | Buffer, RegExp]>([
    ['an empty file', '', /missing columns: CPR No, .*Remitted On/],
    ['title lines only', 'Courier A statement\nMerchant: Demo\n', /missing columns/],
    [
      'the header below line 10',
      aFile([good], { titles: Array.from({ length: 10 }, (_, i) => `title ${i}`) }),
      /missing columns/,
    ],
    [
      'a header without one column',
      aFile([good], { header: A_HEADER.replace('Order Ref', 'Ref') }),
      /missing columns: Order Ref \(/,
    ],
    ['a column twice', aFile([`${good},5`], { header: `${A_HEADER},gst` }), /"GST" appears twice/],
    [
      'UTF-16 (Excel "Unicode text")',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(aFile([good]), 'utf16le')]),
      /UTF-16/,
    ],
    [
      'an unclosed quote',
      aFile(['C1,T1,"ORD-1,100,10,0,90,01/11/2026,02/11/2026', good]),
      /Quote Not Closed/,
    ],
  ])('fails the whole file for %s, with a clear reason', async (_name, text, message) => {
    const error = await parseA(text).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileFormatError);
    expect((error as Error).message).toMatch(message);
  });

  it('fails, instead of waiting forever, when the file cannot be read to the end', async () => {
    const broken = new Readable({ read() {} });
    broken.push(aFile([good]));
    setTimeout(() => broken.destroy(new Error('EIO: i/o error, read')), 10);
    await expect(collect(parseCourierA(broken))).rejects.toThrow(/EIO/);
  });

  it('a statement with a header and no rows is an empty statement, not an error', async () => {
    expect(await parseA(aFile([]))).toEqual([]);
  });

  it('keeps each row identity exactly as before, so a re-upload of an old file is still a duplicate', async () => {
    // The hash input is the record keyed by the file's own header, values trimmed: what the
    // previous reader produced. Changing it would turn every re-uploaded row into a "changed" one.
    const results = await parseA(aFile([row('100', '10', '0', '90')]));
    const [r] = results;
    // Key order matters: the hash is of the serialized record.
    expect(JSON.stringify(r.kind === 'row' && r.row.raw)).toBe(
      '{"CPR No":"C1","Tracking No":"T1","Order Ref":"ORD-1","COD Amount":"100","Delivery Charges":"10",' +
        '"GST":"0","Net Payable":"90","Delivered On":"01/11/2026","Remitted On":"02/11/2026"}',
    );
    expect(r.kind === 'row' && r.row.rowSha256).toBe(
      sha256(JSON.stringify(r.kind === 'row' ? r.row.raw : null)),
    );
  });
});

// ---------------------------------------------------------------------------------------------
// psp_x (CSV, any currency, UTC timestamps -> Karachi business date)

const P_HEADER = 'id,type,order_reference,amount,fee,net,currency,available_on_utc';
const parseP = (rows: string[], header = P_HEADER) =>
  collect(parsePspX(Readable.from([[header, ...rows].join('\n') + '\n'])));
const charge = (
  amount: string,
  fee: string,
  net: string,
  currency = 'PKR',
  at = '2026-11-02T10:00:00Z',
  type = 'charge',
) => `ch_1,${type},ORD-1,${amount},${fee},${net},${currency},${at}`;
const P = { gross: '100.00', fee: '3.00', net: '97.00', date: '2026-11-02', ref: 'ORD-1', currency: 'PKR' };

describe('psp_x: messy rows', () => {
  it.each<[string, string, Outcome]>([
    ['plain', charge('100.00', '3.00', '97.00'), P],
    ['US dollars with the sign', charge('$100.00', '$3.00', '$97.00', 'USD'), { ...P, currency: 'USD' }],
    ['lowercase currency code', charge('100', '3', '97', 'usd'), { ...P, currency: 'USD' }],
    [
      'dirhams with the code before or after',
      charge('AED 100', '3 AED', 'AED97', 'AED'),
      { ...P, currency: 'AED' },
    ],
    ['euros', charge('€100', '€3', '€97', 'EUR'), { ...P, currency: 'EUR' }],
    ['pounds', charge('£100', '£3', '£97', 'GBP'), { ...P, currency: 'GBP' }],
    ['Saudi riyals', charge('SR 100', 'SAR 3', '97 SR', 'SAR'), { ...P, currency: 'SAR' }],
    ['Indian rupees with Rs', charge('Rs 100', '₹3', '97', 'INR'), { ...P, currency: 'INR' }],
    ['rupees marker on a USD line', charge('Rs 100', '3', '97', 'USD'), { error: 'invalid_amount' }],
    ['a pound sign on a EUR line', charge('£100', '3', '97', 'EUR'), { error: 'invalid_amount' }],
    ['another currency code than the line', charge('100 PKR', '3', '97', 'USD'), { error: 'invalid_amount' }],
    ['a marker but no currency on the line', charge('$100', '3', '97', ''), { error: 'invalid_field' }],
    ['a two-letter currency', charge('100', '3', '97', 'PK'), { error: 'invalid_field' }],
    [
      'type in another case with spaces',
      charge('100.00', '3.00', '97.00', 'PKR', '2026-11-02T10:00:00Z', ' Charge '),
      P,
    ],
    [
      'late evening UTC is the next Karachi day',
      charge('100.00', '3.00', '97.00', 'PKR', '2026-11-02T20:00:00Z'),
      { ...P, date: '2026-11-03' },
    ],
    ['fee bigger than the amount', charge('1.00', '2.00', '-1.00'), { error: 'invalid_amount' }],
    ['zero amount', charge('0', '0', '0'), { error: 'invalid_amount' }],
    ['blank fee', charge('100', '', '100'), { error: 'invalid_amount' }],
    ['net that does not add up', charge('100', '3', '96'), { error: 'arithmetic_mismatch' }],
    [
      'timestamp with an offset',
      charge('100', '3', '97', 'PKR', '2026-11-02T10:00:00+05:00'),
      { error: 'invalid_date' },
    ],
    ['date only', charge('100', '3', '97', 'PKR', '2026-11-02'), { error: 'invalid_date' }],
    [
      'unknown type',
      charge('100', '3', '97', 'PKR', '2026-11-02T10:00:00Z', 'dispute'),
      { error: 'invalid_field' },
    ],
    [
      'refund',
      charge('100', '3', '97', 'PKR', '2026-11-02T10:00:00Z', 'refund'),
      { error: 'unsupported_type' },
    ],
    ['payout total', charge('100', '3', '97', 'PKR', '2026-11-02T10:00:00Z', 'payout'), 'skip'],
    ['a cell missing', 'ch_1,charge,ORD-1,100,3,97,PKR', { error: 'malformed_row' }],
  ])('%s', async (_name, line, expected) => {
    const [result] = await parseP([line]);
    expect(outcome(result)).toEqual(expected);
  });

  it('finds a header written in another case, with columns reordered', async () => {
    const [result] = await parseP(
      ['PKR,charge,ch_1,ORD-1,100.00,3.00,97.00,2026-11-02T10:00:00Z'],
      'Currency,Type,ID,Order_Reference,Amount,Fee,Net,Available_On_UTC',
    );
    expect(outcome(result)).toEqual(P);
  });
});

// ---------------------------------------------------------------------------------------------
// courier_b (XLSX, PKR, ISO dates; cells can be numbers, dates, formulas or rich text)

const B_COLUMNS = [
  'Payout ID',
  'Consignment #',
  'Customer Ref',
  'Status',
  'Collected Amount',
  'Service Fee',
  'Payout Amount',
  'Payment Date',
];

async function parseB(
  rows: ExcelJS.CellValue[][],
  { header = B_COLUMNS, titles = [] as string[][], sheet = 'Payout' } = {},
) {
  const workbook = new ExcelJS.Workbook();
  const ws = workbook.addWorksheet(sheet);
  for (const t of titles) ws.addRow(t);
  ws.addRow(header);
  for (const r of rows) ws.addRow(r);
  const dir = await mkdtemp(join(tmpdir(), 'messy-b-'));
  const path = join(dir, 'b.xlsx');
  await writeFile(path, Buffer.from(await workbook.xlsx.writeBuffer()));
  return collect(parseCourierB(path));
}
const B = { gross: '100.00', fee: '10.00', net: '90.00', date: '2026-11-02', ref: 'ORD-1', currency: 'PKR' };
const bRow = (
  collected: ExcelJS.CellValue,
  fee: ExcelJS.CellValue,
  payout: ExcelJS.CellValue,
  status = 'Delivered',
  date: ExcelJS.CellValue = '2026-11-02',
) => ['P1', '12345', 'ORD-1', status, collected, fee, payout, date];

describe('courier_b: messy cells', () => {
  it.each<[string, ExcelJS.CellValue[], Outcome]>([
    ['numbers as numbers', bRow(100, 10, 90), B],
    ['amounts as text', bRow('100.00', '10.00', '90.00'), B],
    [
      'amounts with Rs and grouping',
      bRow('Rs 1,200', 'Rs 10', '1,190'),
      { ...B, gross: '1200.00', net: '1190.00' },
    ],
    ['a real date cell', bRow(100, 10, 90, 'Delivered', new Date(Date.UTC(2026, 10, 2))), B],
    ['a formula, read by its result', bRow(100, 10, { formula: 'E2-F2', result: 90 }), B],
    ['rich text', bRow({ richText: [{ text: '10' }, { text: '0' }] }, 10, 90), B],
    ['status in capitals', bRow(100, 10, 90, 'DELIVERED'), B],
    [
      'a returned parcel costs its fee (RTO)',
      bRow(0, 150, -150, 'Returned'),
      { ...B, gross: '0.00', fee: '150.00', net: '-150.00' },
    ],
    ['a delivered parcel paying out less than nothing', bRow(100, 150, -50), { error: 'invalid_amount' }],
    ['a float artifact is not rounded', bRow(0.1 + 0.2, 0, 0.1 + 0.2), { error: 'invalid_amount' }],
    ['dollar amounts on a PKR statement', bRow('$100', 10, 90), { error: 'invalid_amount' }],
    ['a date written DD/MM', bRow(100, 10, 90, 'Delivered', '02/11/2026'), { error: 'invalid_date' }],
    ['an unknown status', bRow(100, 10, 90, 'In transit'), { error: 'invalid_field' }],
    [
      'a consignment number with letters',
      ['P1', 'CN-12345', 'ORD-1', 'Delivered', 100, 10, 90, '2026-11-02'],
      { error: 'invalid_field' },
    ],
  ])('%s', async (_name, cells, expected) => {
    const [result] = await parseB([cells]);
    expect(outcome(result)).toEqual(expected);
  });

  it('finds the header under title rows, in another case', async () => {
    const results = await parseB([bRow(100, 10, 90)], {
      titles: [['Courier B payout report'], ['Generated 02/11/2026']],
      header: B_COLUMNS.map((c) => c.toUpperCase()),
    });
    expect(results.map(outcome)).toEqual([B]);
  });

  it('skips blank rows between data rows', async () => {
    const results = await parseB([
      bRow(100, 10, 90),
      [],
      ['P2', '12346', 'ORD-2', 'Delivered', 50, 5, 45, '2026-11-02'],
    ]);
    expect(results.map(outcome)).toEqual([
      B,
      { ...B, gross: '50.00', fee: '5.00', net: '45.00', ref: 'ORD-2' },
    ]);
  });

  it.each<[string, Parameters<typeof parseB>[1], RegExp]>([
    ['the sheet has another name', { sheet: 'Sheet1' }, /sheet "Payout" not found/],
    [
      'a column is missing',
      { header: B_COLUMNS.filter((c) => c !== 'Service Fee') },
      /missing columns: Service Fee/,
    ],
    ['a column appears twice', { header: [...B_COLUMNS, 'service fee'] }, /"Service Fee" appears twice/],
    [
      'the header is below row 10',
      { titles: Array.from({ length: 10 }, (_, i) => [`t${i}`]) },
      /missing columns/,
    ],
  ])('fails the whole file when %s', async (_name, options, message) => {
    const error = await parseB([bRow(100, 10, 90)], options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileFormatError);
    expect((error as Error).message).toMatch(message);
  });
});

// ---------------------------------------------------------------------------------------------
// The money parser on its own

describe('parseMoneyMinor', () => {
  it.each<[string, string | undefined, bigint | null]>([
    ['1250.00', undefined, 125000n],
    ['1,250.5', undefined, 125050n],
    ['12,34,567.89', undefined, 123456789n],
    ['-5', undefined, -500n],
    ['Rs 5', undefined, null], // no currency given: no marker accepted (the JSON API)
    ['Rs 5', 'PKR', 500n],
    ['-Rs 5', 'PKR', -500n],
    ['Rs -5', 'PKR', -500n],
    ['PKR1,20,000', 'pkr', 12000000n],
    ['US$ 9.99', 'USD', 999n],
    ['$9.99', 'CAD', 999n], // "$" is the line's own dollar
    ['¥500', 'JPY', 50000n],
    ['500 円', 'JPY', 50000n],
    ['Dhs 10', 'AED', 1000n],
    ['10 CHF', 'CHF', 1000n], // any ISO code for its own currency
    ['10 CHF', 'EUR', null],
    ['€10', 'GBP', null],
    ['Rs Rs 5', 'PKR', null],
    ['5 Rs 5', 'PKR', null],
    ['$', 'USD', null],
    ['1,000,00', undefined, null],
    ['10000000000000.01', undefined, null], // above the 10 trillion cap
  ])('%s (%s) -> %s', (input, currency, expected) => {
    expect(parseMoneyMinor(input, currency)).toBe(expected);
  });
});
