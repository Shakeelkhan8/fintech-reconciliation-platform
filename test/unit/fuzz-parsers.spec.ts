// Generated messy data with a known truth. Each amount is written in a style that must be read
// (plain, grouped, lakh, the line's currency marker, odd spacing) or one that must be rejected
// (European comma, brackets, scientific, 3 decimals, another currency, space grouping). The
// parser must return exactly the truth or a row error, never a different number. Seeded, so a
// failure reproduces.
import { Readable } from 'node:stream';
import { parseCourierA } from '../../src/ingestion/formats/courier-a.js';
import { parsePspX } from '../../src/ingestion/formats/psp-x.js';
import { FileFormatError, type ParseResult } from '../../src/ingestion/formats/types.js';

const SEED = Number(process.env.FUZZ_SEED ?? 20261125);
const RUNS = Number(process.env.FUZZ_RUNS ?? 1500);

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (max: number) => Math.floor(next() * max),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
    chance: (p: number) => next() < p,
  };
}
type Rng = ReturnType<typeof rng>;

async function collect(gen: AsyncGenerator<ParseResult>) {
  const out: ParseResult[] = [];
  for await (const r of gen) out.push(r);
  return out;
}

const MARKERS: Record<string, string[]> = {
  PKR: ['Rs', 'Rs.', '₨', 'PKR', 'pkr'],
  USD: ['$', 'US$', 'USD'],
  EUR: ['€', 'EUR'],
  GBP: ['£', 'GBP'],
  AED: ['AED', 'Dh', 'Dhs'],
  SAR: ['SAR', 'SR'],
};
const CURRENCIES = Object.keys(MARKERS);

const group = (digits: string, lakh: boolean) => {
  if (!lakh || digits.length <= 3) return digits.replace(/\B(?=(\d{3})+$)/g, ',');
  const head = digits.slice(0, -3).replace(/\B(?=(\d{2})+$)/g, ',');
  return `${head},${digits.slice(-3)}`;
};

/** Writes minor units in a random style; says whether the parser must accept it. */
function render(r: Rng, minor: bigint, currency: string): { text: string; valid: boolean } {
  const whole = (minor / 100n).toString();
  const cents = (minor % 100n).toString().padStart(2, '0');
  const fraction =
    cents === '00' && r.chance(0.5)
      ? ''
      : r.chance(0.2) && cents.endsWith('0')
        ? `.${cents[0]}`
        : `.${cents}`;

  if (r.chance(0.25)) {
    const other = r.pick(CURRENCIES.filter((c) => c !== currency));
    const bad = [
      () => `${whole.replace(/\B(?=(\d{3})+$)/g, '.')},${cents}`, // European: 1.234,56
      () => `(${whole}.${cents})`,
      () => `${(Number(minor) / 100).toExponential(3).toUpperCase()}`,
      () => `${whole}.${cents}5`,
      () => `${r.pick(MARKERS[other])} ${whole}.${cents}`,
      () => (whole.length > 3 ? `${whole.slice(0, -3)} ${whole.slice(-3)}.${cents}` : `${whole}.${cents}.0`),
      () => `${whole}.${cents} ${r.pick(MARKERS[other])}`,
      () => (whole.length > 3 ? `${whole.slice(0, -3)},${whole.slice(-3)}0.${cents}` : `--${whole}`),
    ];
    const text = r.pick(bad)();
    // Written by a spreadsheet, a cell with a comma is quoted.
    return { text: text.includes(',') ? `"${text}"` : text, valid: false };
  }

  let text = r.chance(0.5) ? `${group(whole, r.chance(0.5))}${fraction}` : `${whole}${fraction}`;
  if (r.chance(0.4)) {
    const marker = r.pick(MARKERS[currency]);
    text = r.chance(0.5)
      ? `${marker}${r.chance(0.5) ? ' ' : ''}${text}`
      : `${text}${r.chance(0.5) ? ' ' : ''}${marker}`;
  }
  if (r.chance(0.2)) text = `${r.pick([' ', ' ', '  '])}${text}${r.pick(['', ' ', ' '])}`;
  return { text: /[,"]/.test(text) ? `"${text}"` : text, valid: true };
}

const amount = (r: Rng) => BigInt(r.pick([0, 1, 5, 99, 100, 1050, 99999, 12345678, 1000000000]) + r.int(100));

describe(`fuzz: courier_a amounts and dates (seed ${SEED}, ${RUNS} rows)`, () => {
  it('reads every row as exactly its true values, or rejects it', async () => {
    const r = rng(SEED);
    const failures: string[] = [];
    for (let i = 0; i < RUNS; i++) {
      const gross = amount(r) + 10_000n;
      const charges = BigInt(r.int(Number(gross / 2n)));
      const gst = BigInt(r.int(Number(gross - charges)));
      const net = gross - charges - gst;
      const cells = [gross, charges, gst, net].map((m) => render(r, m, 'PKR'));

      const day = 1 + r.int(28);
      const month = 1 + r.int(12);
      const date = (d: number, m: number) => {
        const style = r.int(10);
        if (style === 0)
          return { text: `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, valid: false };
        if (style === 1) return { text: `${d}/${m}/26`, valid: false };
        if (style === 2) return { text: `${String(d).padStart(2, '0')}/13/2026`, valid: false };
        return {
          text: r.chance(0.5)
            ? `${d}/${m}/2026`
            : `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/2026`,
          valid: true,
        };
      };
      const delivered = date(day, month);
      const remitted = date(day, month);

      const line = `CPR-${i},TRK-${i},ORD-${i},${cells.map((c) => c.text).join(',')},${delivered.text},${remitted.text}`;
      const file = `Courier A\nMerchant: X\nCPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On\n${line}\n`;
      const [result] = await collect(parseCourierA(Readable.from([file])));

      const expected = !cells.every((c) => c.valid)
        ? 'invalid_amount'
        : !delivered.valid || !remitted.valid
          ? 'invalid_date'
          : 'row';
      const got = result.kind === 'row' ? 'row' : result.kind === 'error' ? result.error.reason : 'skip';
      if (got !== expected) failures.push(`${line} -> ${got}, expected ${expected}`);
      else if (result.kind === 'row') {
        const { grossMinor, feeMinor, netMinor, valueDate } = result.row;
        const iso = `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (grossMinor !== gross || feeMinor !== charges + gst || netMinor !== net || valueDate !== iso) {
          failures.push(
            `${line} -> ${grossMinor}/${feeMinor}/${netMinor}/${valueDate}, expected ${gross}/${charges + gst}/${net}/${iso}`,
          );
        }
      }
    }
    expect(failures.slice(0, 10)).toEqual([]);
  });
});

describe(`fuzz: psp_x amounts in many currencies (seed ${SEED}, ${RUNS} rows)`, () => {
  it('reads every row as exactly its true values, or rejects it', async () => {
    const r = rng(SEED + 1);
    const failures: string[] = [];
    for (let i = 0; i < RUNS; i++) {
      const currency = r.pick(CURRENCIES);
      const gross = amount(r) + 1n;
      const fee = BigInt(r.int(Number(gross)));
      const cells = [gross, fee, gross - fee].map((m) => render(r, m, currency));
      const code = r.pick([currency, currency.toLowerCase()]);
      const line = `ch_${i},charge,ORD-${i},${cells.map((c) => c.text).join(',')},${code},2026-11-02T10:00:00Z`;
      const [result] = await collect(
        parsePspX(
          Readable.from([`id,type,order_reference,amount,fee,net,currency,available_on_utc\n${line}\n`]),
        ),
      );

      const expected = cells.every((c) => c.valid) ? 'row' : 'invalid_amount';
      const got = result.kind === 'row' ? 'row' : result.kind === 'error' ? result.error.reason : 'skip';
      if (got !== expected) failures.push(`${line} -> ${got}, expected ${expected}`);
      else if (result.kind === 'row') {
        const { grossMinor, feeMinor, netMinor, currency: stored } = result.row;
        if (grossMinor !== gross || feeMinor !== fee || netMinor !== gross - fee || stored !== currency) {
          failures.push(`${line} -> ${grossMinor}/${feeMinor}/${netMinor} ${stored}`);
        }
      }
    }
    expect(failures.slice(0, 10)).toEqual([]);
  });
});

describe(`fuzz: corrupted files (seed ${SEED}, ${RUNS} files)`, () => {
  const GOOD = [
    'Courier A statement',
    'Merchant: Demo',
    'CPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On',
    'C1,T1,ORD-1,"3,450.00",180.00,28.80,"3,241.20",05/11/2026,12/11/2026',
    'C1,T2,ORD-2,1200,150,24,1026,06/11/2026,12/11/2026',
    'C1,T3,,Rs 500,50,0,450,6/11/2026,12/11/2026',
    'TOTAL,,,,,,"4,717.20",,',
  ].join('\n');
  const JUNK = [
    '"',
    ',',
    '\n',
    '\r\n',
    ' ',
    '-',
    '.',
    '0',
    '9',
    'Rs',
    ' ',
    '﻿',
    'é',
    '\u0000',
    '$',
    '(',
    ')',
  ];

  it('never crashes or hangs, and every row it keeps is internally consistent', async () => {
    const r = rng(SEED + 2);
    for (let i = 0; i < RUNS; i++) {
      let text = GOOD;
      for (let m = 1 + r.int(4); m > 0; m--) {
        const at = r.int(text.length);
        const op = r.int(4);
        if (op === 0)
          text = text.slice(0, at) + text.slice(at + 1 + r.int(3)); // delete
        else if (op === 1)
          text = text.slice(0, at) + r.pick(JUNK) + text.slice(at); // insert
        else if (op === 2) {
          const lines = text.split('\n'); // duplicate a line
          lines.splice(r.int(lines.length), 0, r.pick(lines));
          text = lines.join('\n');
        } else text = text.slice(0, at) + r.pick(JUNK) + text.slice(at + 1); // replace
      }

      let results: ParseResult[];
      try {
        results = await collect(parseCourierA(Readable.from([text])));
      } catch (err) {
        // The only acceptable whole-file failure is one the reader names.
        if (!(err instanceof FileFormatError))
          throw new Error(`case ${i}: ${(err as Error).stack}\n${JSON.stringify(text)}`);
        continue;
      }
      for (const res of results) {
        if (res.kind !== 'row') continue;
        const { grossMinor, feeMinor, netMinor, valueDate, currency } = res.row;
        const ok =
          grossMinor >= 0n &&
          feeMinor >= 0n &&
          netMinor >= 0n &&
          netMinor === grossMinor - feeMinor &&
          /^\d{4}-\d{2}-\d{2}$/.test(valueDate) &&
          !Number.isNaN(Date.parse(valueDate)) &&
          currency === 'PKR';
        if (!ok)
          throw new Error(
            `case ${i}: inconsistent row ${JSON.stringify(res.row, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`,
          );
      }
    }
  }, 120_000);
});
