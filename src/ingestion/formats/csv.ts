import { Readable } from 'node:stream';
import { CsvError, parse } from 'csv-parse';
import { FileFormatError } from './types.js';

/** Title lines a statement may carry above its header. */
export const HEADER_SEARCH_LINES = 10;

export type CsvItem<C extends string = string> =
  | {
      kind: 'record';
      /** Exactly as the file has it, keyed by its own header: stored, and hashed for the row key. */
      record: Record<string, string>;
      /** The required columns by their canonical names. */
      fields: Record<C, string>;
      line: number;
    }
  | { kind: 'malformed'; raw: Record<string, string>; details: string; line: number };

/**
 * Yields each data row with its line number. The header is the first of the first 10 lines that
 * has every required column, matched ignoring case and spacing. A row with a different number of
 * cells is reported on its own (only trailing empty cells are dropped), never padded: a missing
 * cell would shift every value after it into the wrong column. The file fails only when it can't
 * be read at all: no header, a required column twice, UTF-16, or broken quoting.
 */
export async function* readCsv<C extends string>(
  input: Readable,
  { source, columns }: { source: string; columns: readonly C[] },
): AsyncGenerator<CsvItem<C>> {
  const parser = parse({
    bom: true,
    trim: true,
    skip_empty_lines: true,
    relax_column_count: true,
    info: true,
  });
  // pipe() does not forward errors: a read error (or UTF-16) would leave the parser waiting forever.
  const bytes = rejectUtf16(input, source);
  bytes.on('error', (err) => parser.destroy(err));
  bytes.pipe(parser);

  let header: string[] | null = null;
  let position: Map<C, number> | null = null;
  let closest: readonly C[] = columns; // the fewest missing columns of any line before the header
  let seen = 0;
  try {
    for await (const { record: cells, info } of parser as AsyncIterable<{
      record: string[];
      info: { lines: number };
    }>) {
      if (!header || !position) {
        seen++;
        position = findColumns(cells, columns, source);
        if (position) header = cells;
        else {
          const names = cells.map(normalize);
          const missing = columns.filter((c) => !names.includes(normalize(c)));
          if (missing.length < closest.length) closest = missing;
          if (seen >= HEADER_SEARCH_LINES) break;
        }
        continue;
      }

      const width = trimTrailingEmpty(cells, header.length);
      if (width !== header.length) {
        yield {
          kind: 'malformed',
          raw: Object.fromEntries(cells.map((c, i) => [header![i] ?? `column ${i + 1}`, c])),
          details: `${width} cells, the header has ${header.length}`,
          line: info.lines,
        };
        continue;
      }
      const record = Object.fromEntries(header.map((name, i) => [name, cells[i]]));
      const fields = Object.fromEntries(columns.map((c) => [c, cells[position!.get(c)!]])) as Record<
        C,
        string
      >;
      yield { kind: 'record', record, fields, line: info.lines };
    }
  } catch (err) {
    if (err instanceof CsvError) throw new FileFormatError(`${source}: ${err.message}`);
    throw err;
  }

  if (!header) {
    throw new FileFormatError(
      `${source}: missing columns: ${closest.join(', ')} (no header line among the first ${HEADER_SEARCH_LINES})`,
    );
  }
}

const normalize = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase();

/** Each required column's position, or null if this line is not the header. */
function findColumns<C extends string>(cells: string[], columns: readonly C[], source: string) {
  const names = cells.map(normalize);
  const position = new Map<C, number>();
  for (const column of columns) {
    const at = names.indexOf(normalize(column));
    if (at === -1) return null;
    if (names.indexOf(normalize(column), at + 1) !== -1) {
      throw new FileFormatError(`${source}: column "${column}" appears twice in the header`);
    }
    position.set(column, at);
  }
  return position;
}

/** Drops empty cells past the header's width (a trailing comma); returns the width left. */
function trimTrailingEmpty(cells: string[], width: number): number {
  while (cells.length > width && cells.at(-1) === '') cells.pop();
  return cells.length;
}

/** Excel's "Unicode text" export is UTF-16; read as UTF-8 it would only say "no header". */
function rejectUtf16(input: Readable, source: string): Readable {
  return Readable.from(
    (async function* () {
      let first = true;
      for await (const chunk of input) {
        if (first) {
          first = false;
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
            throw new FileFormatError(`${source}: the file is UTF-16; save it as CSV UTF-8`);
          }
        }
        yield chunk;
      }
    })(),
    { objectMode: false },
  );
}
