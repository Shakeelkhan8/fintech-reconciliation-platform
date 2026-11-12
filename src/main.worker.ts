import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CoreModule } from './core/core.module.js';
import { IngestionWorkerModule } from './ingestion/ingestion.module.js';

@Module({ imports: [CoreModule, IngestionWorkerModule] })
export class WorkerModule {}

// No HTTP server. SIGTERM closes the BullMQ worker, which waits for the active job.
const app = await NestFactory.createApplicationContext(WorkerModule);
app.enableShutdownHooks();
