import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CoreModule } from './core/core.module.js';
import { loadConfig } from './core/config.js';
import { IngestionApiModule } from './ingestion/ingestion.module.js';

@Module({ imports: [CoreModule, IngestionApiModule] })
export class ApiModule {}

const config = loadConfig();
const app = await NestFactory.create(ApiModule);
app.enableShutdownHooks();
await app.listen(config.PORT);
