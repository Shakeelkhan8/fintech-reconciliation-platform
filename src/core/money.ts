const PLAIN = /^\d+(\.\d{1,2})?$/;
const THOUSANDS = /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/;
// Lakh grouping, common in Pakistan and India: 1,20,000 and 12,34,567.89.
const LAKH = /^\d{1,2}(,\d{2})+,\d{3}(\.\d{1,2})?$/;

/** 10 trillion in major units: far above any real line, far below bigint overflow. */
export const MAX_ABS_MINOR = 10n ** 15n;

/**
 * Symbols accepted for the main currencies. Any ISO code is accepted for its own currency. A
 * marker is only stripped when it belongs to the line's currency: "$100" on a PKR line is
 * rejected, never converted. Some symbols are shared ("$", "Rs", "¥"); the line's currency
 * decides, so that is not a guess.
 */
const SYMBOLS: Record<string, readonly string[]> = {
  PKR: ['Rs.', 'Rs', '₨'],
  INR: ['Rs.', 'Rs', '₹'],
  USD: ['US$', '$'],
  CAD: ['CA$', 'C$', '$'],
  AUD: ['AU$', 'A$', '$'],
  EUR: ['€'],
  GBP: ['£'],
  AED: ['Dhs', 'Dh', 'د.إ'],
  SAR: ['SR', '﷼'],
  JPY: ['¥', '円'],
  CNY: ['CN¥', '¥', '元'],
};
const ALL_SYMBOLS = [...new Set(Object.values(SYMBOLS).flat())].sort((a, b) => b.length - a.length);

/**
 * "3,450.00" -> 345000n. Null for anything that isn't an amount with at most 2 decimals: a
 * plain number, thousands or lakh grouping, optionally with the line's currency code or symbol
 * before or after it. With no currency given, no marker is accepted.
 */
export function parseMoneyMinor(input: string, currency?: string): bigint | null {
  let s = input.trim();
  let negative = false;
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1).trim();
  }

  const marker = currencyMarker(s);
  if (marker) {
    if (!currency || !accepts(currency, marker.text)) return null;
    s = marker.rest;
    if (!negative && s.startsWith('-')) {
      negative = true;
      s = s.slice(1).trim();
    }
  }

  if (!PLAIN.test(s) && !THOUSANDS.test(s) && !LAKH.test(s)) return null;
  const [whole, fraction = ''] = s.replaceAll(',', '').split('.');
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (minor > MAX_ABS_MINOR) return null;
  return negative ? -minor : minor;
}

/** A currency code or symbol at the start or end, with the amount that is left. */
function currencyMarker(s: string): { text: string; rest: string } | null {
  const code = /^([A-Za-z]{3})\s*(.+)$/.exec(s) ?? /^(.+?)\s*([A-Za-z]{3})$/.exec(s);
  if (code) {
    const [text, rest] = /^[A-Za-z]{3}/.test(s) ? [code[1], code[2]] : [code[2], code[1]];
    if (/^[A-Za-z]{3}$/.test(text) && !ALL_SYMBOLS.includes(text))
      return { text: text.toUpperCase(), rest: rest.trim() };
  }
  for (const symbol of ALL_SYMBOLS) {
    if (s.startsWith(symbol)) return { text: symbol, rest: s.slice(symbol.length).trim() };
    if (s.endsWith(symbol)) return { text: symbol, rest: s.slice(0, -symbol.length).trim() };
  }
  return null;
}

function accepts(currency: string, marker: string): boolean {
  const code = currency.toUpperCase();
  return marker === code || (SYMBOLS[code] ?? []).includes(marker);
}

/** 345000n -> "3450.00". */
export function formatMinor(minor: bigint): string {
  const sign = minor < 0n ? '-' : '';
  const abs = minor < 0n ? -minor : minor;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}
