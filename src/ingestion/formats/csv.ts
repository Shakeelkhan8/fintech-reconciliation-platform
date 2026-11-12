import type { Readable } from 'node:stream';
import { CsvError, parse } from 'csv-parse';
import { FileFormatError } from './types.js';

interface CsvOptions {
  source: string;
  columns: readonly string[];
  headerLine: number;
}

/** Yields each record with its line number. A missing column or broken CSV fails the whole file. */
export async function* readCsv(
  input: Readable,
  { source, columns, headerLine }: CsvOptions,
): AsyncGenerator<{ record: Record<string, string>; line: number }> {
  const parser = input.pipe(
    parse({
      bom: true,
      from_line: headerLine,
      columns: (header: string[]) => {
        const missing = columns.filter((c) => !header.includes(c));
        if (missing.length > 0) {
          throw new FileFormatError(`${source}: missing columns: ${missing.join(', ')}`);
        }
        return header;
      },
      trim: true,
      skip_empty_lines: true,
      info: true,
    }),
  );

  try {
    for await (const { record, info } of parser as AsyncIterable<{
      record: Record<string, string>;
      info: { lines: number };
    }>) {
      yield { record, line: info.lines };
    }
  } catch (err) {
    if (err instanceof CsvError) throw new FileFormatError(`${source}: ${err.message}`);
    throw err;
  }
}
