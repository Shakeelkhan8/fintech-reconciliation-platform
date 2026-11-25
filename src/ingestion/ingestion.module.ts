import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { loadConfig } from '../core/config.js';
import { MatchWriterModule } from '../matching/match-writer.js';
import { MatchTriggerModule } from '../matching/matching.module.js';
import { IngestionController } from './ingestion.controller.js';
import { uploadTmpDir } from './ingestion.paths.js';
import { IngestionProcessor } from './ingestion.processor.js';
import { ingestionQueue } from './ingestion.queue.js';
import { IngestionRunner } from './ingestion.runner.js';
import { IngestionService } from './ingestion.service.js';

/** HTTP side: accepts uploads and enqueues work. */
@Module({
  imports: [
    ingestionQueue(),
    MulterModule.registerAsync({
      useFactory: () => {
        const config = loadConfig();
        return {
          dest: uploadTmpDir(config.UPLOAD_DIR),
          limits: { fileSize: config.MAX_UPLOAD_BYTES, files: 1, fields: 5 },
        };
      },
    }),
  ],
  controllers: [IngestionController],
  providers: [IngestionService],
})
export class IngestionApiModule {}

/** Worker side: consumes the ingestion queue. */
@Module({
  imports: [ingestionQueue(), MatchTriggerModule, MatchWriterModule],
  providers: [IngestionRunner, IngestionProcessor],
  exports: [IngestionRunner],
})
export class IngestionWorkerModule {}
