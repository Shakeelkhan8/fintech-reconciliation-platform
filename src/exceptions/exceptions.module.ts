import { Module } from '@nestjs/common';
import { MatchWriterModule } from '../matching/match-writer.js';
import { ExceptionsController } from './exceptions.controller.js';
import { ExceptionsService } from './exceptions.service.js';

@Module({
  imports: [MatchWriterModule],
  controllers: [ExceptionsController],
  providers: [ExceptionsService],
  exports: [ExceptionsService],
})
export class ExceptionsApiModule {}
