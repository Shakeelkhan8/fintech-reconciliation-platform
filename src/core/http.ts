import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * HTTP settings shared by main.api and the e2e tests, so tests exercise the real limits.
 * 1 MB fits the largest allowed batch (1,000 expected payments is about 110 KB);
 * the Express default of 100 KB rejected it with 413.
 */
export function configureHttp(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: '1mb' });
}
