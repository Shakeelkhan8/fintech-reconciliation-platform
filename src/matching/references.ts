// One parcel for several orders: "ORD-1 / ORD-2", "ORD-1, ORD-2", "ORD-1 + ORD-2".
// The same pattern is used in SQL (regexp_split_to_array), so both sides split alike.
export const REFERENCE_SEPARATORS = String.raw`\s*[/,;+|&]\s*`;

export function splitReferences(reference: string): string[] {
  return [...new Set(reference.split(new RegExp(REFERENCE_SEPARATORS)).filter(Boolean))];
}
