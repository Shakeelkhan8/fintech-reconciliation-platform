const DMY = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

/**
 * DD/MM/YYYY to ISO "YYYY-MM-DD"; a 1-digit day or month (5/11/2026) is the same date, since the
 * format fixes the order. Rejects impossible dates such as 31/02/2026, and 2-digit years.
 */
export function parseDmy(input: string): string | null {
  const m = DMY.exec(input.trim());
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  const date = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)));
  if (
    date.getUTCFullYear() !== Number(yyyy) ||
    date.getUTCMonth() !== Number(mm) - 1 ||
    date.getUTCDate() !== Number(dd)
  ) {
    return null;
  }
  return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/** Strict YYYY-MM-DD; rejects impossible dates. */
export function parseIsoDate(input: string): string | null {
  const value = input.trim();
  if (!ISO_DATE.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) ? value : null;
}

/** "2026-11-10T19:30:00Z" -> the business date in Asia/Karachi (UTC+5): "2026-11-11". */
export function karachiDateOf(input: string): string | null {
  const value = input.trim();
  if (!UTC_TIMESTAMP.test(value)) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time + 5 * 3_600_000).toISOString().slice(0, 10);
}
