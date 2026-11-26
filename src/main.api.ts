import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { CoreModule } from './core/core.module.js';
import { loadConfig } from './core/config.js';
import { configureHttp } from './core/http.js';
import { NestLogger } from './core/logging.js';
import { PrismaService } from './core/prisma.service.js';
import { DeskApiModule } from './desk/desk.module.js';
import { ExceptionsApiModule } from './exceptions/exceptions.module.js';
import { ExpectedPaymentsApiModule } from './expected-payments/expected-payments.module.js';
import { IngestionApiModule } from './ingestion/ingestion.module.js';
import { LedgerApiModule } from './ledger/ledger.module.js';
import { MatchReversalApiModule } from './matching/matching.module.js';
import { WebhooksApiModule } from './webhooks/webhooks.module.js';
import { HealthModule } from './core/health.js';

@Module({
  imports: [
    CoreModule,
    IngestionApiModule,
    ExpectedPaymentsApiModule,
    LedgerApiModule,
    ExceptionsApiModule,
    DeskApiModule,
    MatchReversalApiModule,
    WebhooksApiModule,
    HealthModule,
  ],
})
export class ApiModule {}

const config = loadConfig();
const app = await NestFactory.create<NestExpressApplication>(ApiModule, { bufferLogs: true });
app.useLogger(new NestLogger());
configureHttp(app);
await app.get(PrismaService).assertRowLevelSecurityApplies();
app.enableShutdownHooks();
await app.listen(config.PORT);
