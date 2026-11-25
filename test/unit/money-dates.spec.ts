import { parseDmy } from '../../src/ingestion/formats/dates.js';
import { MAX_ABS_MINOR, parseMoneyMinor } from '../../src/core/money.js';

describe('parseMoneyMinor', () => {
  it.each([
    ['3,450.00', 345000n],
    ['3450', 345000n],
    ['1,234,567.5', 123456750n],
    ['0.01', 1n],
    ['  28.80 ', 2880n],
    ['-150.5', -15050n],
    ['0', 0n],
  ])('parses %j to %s minor units', (input, expected) => {
    expect(parseMoneyMinor(input)).toBe(expected);
  });

  it.each(['12.345', '1,25.00', '12,50', '1.2.3', 'PKR 100', '', '1e3', '١٢٣', '--1', '.5', '1.'])(
    'rejects %j',
    (input) => {
      expect(parseMoneyMinor(input)).toBeNull();
    },
  );

  it('rejects amounts above the sanity ceiling instead of overflowing bigint columns', () => {
    expect(parseMoneyMinor('10000000000000.00')).toBe(MAX_ABS_MINOR);
    expect(parseMoneyMinor('10000000000000.01')).toBeNull();
  });
});

describe('parseDmy', () => {
  it('converts DD/MM/YYYY to ISO', () => {
    expect(parseDmy('05/11/2026')).toBe('2026-11-05');
    expect(parseDmy('5/1/2026')).toBe('2026-01-05'); // the format fixes the order, so 1 digit is the same date
    expect(parseDmy('29/02/2028')).toBe('2028-02-29');
  });

  it.each(['31/02/2026', '29/02/2026', '00/01/2026', '01/13/2026', '2026-11-05', '5/11/26', '5//2026', ''])(
    'rejects %j',
    (input) => {
      expect(parseDmy(input)).toBeNull();
    },
  );
});
