import type { NestExpressApplication } from '@nestjs/platform-express';
import { ErrorFilter } from './errors.js';
import { requestLogging } from './logging.js';

// Shared with the e2e tests. 1 MB fits a full batch of 1,000 expected payments; Express defaults to 100 KB.
export function configureHttp(app: NestExpressApplication): void {
  app.use(requestLogging());
  app.useBodyParser('json', { limit: '1mb' });
  app.useGlobalFilters(new ErrorFilter());
}
