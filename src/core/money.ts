const PLAIN = /^-?\d+(\.\d{1,2})?$/;
const GROUPED = /^-?\d{1,3}(,\d{3})+(\.\d{1,2})?$/;

/** 10 trillion in major units: far above any real line, far below bigint overflow. */
export const MAX_ABS_MINOR = 10n ** 15n;

/** "3,450.00" -> 345000n. Null for anything that isn't a plain amount with at most 2 decimals. */
export function parseMoneyMinor(input: string): bigint | null {
  const s = input.trim();
  if (!PLAIN.test(s) && !GROUPED.test(s)) return null;

  const negative = s.startsWith('-');
  const [whole, fraction = ''] = s.replace('-', '').replaceAll(',', '').split('.');
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (minor > MAX_ABS_MINOR) return null;
  return negative ? -minor : minor;
}

/** 345000n -> "3450.00". */
export function formatMinor(minor: bigint): string {
  const sign = minor < 0n ? '-' : '';
  const abs = minor < 0n ? -minor : minor;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}
