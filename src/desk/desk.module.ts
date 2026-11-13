import { Module } from '@nestjs/common';
import { CandidateFinder } from './candidates.js';
import { DeskController } from './desk.controller.js';

/** The exception desk, HTTP side: candidate retrieval (and later, proposals). */
@Module({
  controllers: [DeskController],
  providers: [CandidateFinder],
  exports: [CandidateFinder],
})
export class DeskApiModule {}
