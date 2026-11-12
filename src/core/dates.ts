/**
 * Start of a business date as an instant. v0.1 has one business time zone,
 * Asia/Karachi (UTC+5, no DST); per-tenant zones are not built yet.
 */
export const businessDateStart = (isoDate: string): Date => new Date(`${isoDate}T00:00:00+05:00`);
