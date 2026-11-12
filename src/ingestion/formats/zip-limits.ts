import yauzl from 'yauzl';
import { FileFormatError } from './types.js';

const LIMITS = { maxEntries: 1_000, maxUnzippedBytes: 50 * 1024 * 1024 };

/**
 * Unzips every entry once, counting real bytes, and rejects the file past the limits.
 * An xlsx is a zip, so a small upload can expand to gigabytes; the declared sizes in
 * the zip can lie, so they are not trusted.
 */
export function checkZipLimits(path: string, limits = LIMITS): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, validateEntrySizes: true }, (openError, zip) => {
      if (openError) return reject(new FileFormatError(`not a valid xlsx file: ${openError.message}`));

      let done = false;
      let entries = 0;
      let unzippedBytes = 0;
      const fail = (message: string) => {
        if (done) return;
        done = true;
        zip.close();
        reject(new FileFormatError(message));
      };

      zip.on('error', (err: Error) => fail(`not a valid xlsx file: ${err.message}`));
      zip.on('end', () => {
        done = true;
        resolve();
      });
      zip.on('entry', (entry: yauzl.Entry) => {
        if (++entries > limits.maxEntries) return fail(`xlsx has more than ${limits.maxEntries} entries`);
        if (entry.fileName.endsWith('/')) return zip.readEntry();

        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return fail(`not a valid xlsx file: ${streamError.message}`);
          stream.on('data', (chunk: Buffer) => {
            unzippedBytes += chunk.length;
            if (unzippedBytes > limits.maxUnzippedBytes) {
              stream.destroy();
              fail(`xlsx unzips to more than ${limits.maxUnzippedBytes} bytes`);
            }
          });
          stream.on('error', (err: Error) => fail(`not a valid xlsx file: ${err.message}`));
          stream.on('end', () => {
            if (!done) zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}
