import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { CoreModule } from './core/core.module.js';
import { loadConfig } from './core/config.js';
import { configureHttp } from './core/http.js';
import { ExceptionsApiModule } from './exceptions/exceptions.module.js';
import { ExpectedPaymentsApiModule } from './expected-payments/expected-payments.module.js';
import { IngestionApiModule } from './ingestion/ingestion.module.js';
import { LedgerApiModule } from './ledger/ledger.module.js';
import { WebhooksApiModule } from './webhooks/webhooks.module.js';

@Module({
  imports: [
    CoreModule,
    IngestionApiModule,
    ExpectedPaymentsApiModule,
    LedgerApiModule,
    ExceptionsApiModule,
    WebhooksApiModule,
  ],
})
export class ApiModule {}

const config = loadConfig();
const app = await NestFactory.create<NestExpressApplication>(ApiModule);
configureHttp(app);
app.enableShutdownHooks();
await app.listen(config.PORT);
