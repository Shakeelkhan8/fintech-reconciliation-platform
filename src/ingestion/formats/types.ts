// One source line in canonical form (docs/formats.md). Amounts are in minor units.
export interface CanonicalRow {
  rowNumber: number;
  naturalKey: string;
  rowSha256: string;
  reference: string | null;
  counterparty: string;
  grossMinor: bigint;
  feeMinor: bigint;
  netMinor: bigint;
  currency: string;
  valueDate: string; // YYYY-MM-DD
  raw: Record<string, string>;
}

export interface RowError {
  rowNumber: number;
  reason: RowErrorReason;
  details: string;
  raw: Record<string, string>;
}

export type RowErrorReason =
  | 'missing_field'
  | 'malformed_row'
  | 'invalid_field'
  | 'invalid_amount'
  | 'arithmetic_mismatch'
  | 'invalid_date'
  | 'unsupported_type'
  | 'conflicting_duplicate';

export type ParseResult =
  { kind: 'row'; row: CanonicalRow } | { kind: 'error'; error: RowError } | { kind: 'skip' };

export type Parser = (path: string) => AsyncGenerator<ParseResult>;

// The whole file is unusable (bad header, broken CSV, not a real xlsx). Retrying won't help.
export class FileFormatError extends Error {
  override readonly name = 'FileFormatError';
}
