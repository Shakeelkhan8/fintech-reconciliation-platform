const DMY = /^(\d{2})\/(\d{2})\/(\d{4})$/;

/** Strict DD/MM/YYYY to ISO "YYYY-MM-DD". Rejects impossible dates such as 31/02/2026. */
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
  return `${yyyy}-${mm}-${dd}`;
}
