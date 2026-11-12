// Start of a business date in Asia/Karachi (UTC+5, no DST). Per-tenant time zones come later.
export const businessDateStart = (isoDate: string): Date => new Date(`${isoDate}T00:00:00+05:00`);
