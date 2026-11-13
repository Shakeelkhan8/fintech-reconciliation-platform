import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CoreModule } from './core/core.module.js';
import { NestLogger } from './core/logging.js';
import { DeskWorkerModule } from './desk/desk.module.js';
import { IngestionWorkerModule } from './ingestion/ingestion.module.js';
import { MatchingWorkerModule } from './matching/matching.module.js';
import { WebhooksWorkerModule } from './webhooks/webhooks.module.js';

@Module({
  imports: [CoreModule, IngestionWorkerModule, MatchingWorkerModule, WebhooksWorkerModule, DeskWorkerModule],
})
export class WorkerModule {}

// No HTTP server. SIGTERM closes the BullMQ worker, which waits for the active job.
const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true });
app.useLogger(new NestLogger());
app.enableShutdownHooks();
