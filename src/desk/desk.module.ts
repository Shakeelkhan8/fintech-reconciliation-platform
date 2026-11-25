import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { ExceptionsApiModule } from '../exceptions/exceptions.module.js';
import { CandidateFinder } from './candidates.js';
import { DeskController } from './desk.controller.js';
import { DeskProcessor } from './desk.processor.js';
import { DESK_MODEL, deskQueue } from './desk.queue.js';
import { LlmDeskModel, type DeskModel } from './llm.js';
import { ProposalMaker } from './proposal-maker.js';
import { ReviewController } from './review.controller.js';
import { ReviewService } from './review.service.js';

/** HTTP side: candidates and the review queue. */
@Module({
  imports: [ExceptionsApiModule],
  controllers: [DeskController, ReviewController],
  providers: [CandidateFinder, ReviewService],
})
export class DeskApiModule {}

export const deskModelProvider = {
  provide: DESK_MODEL,
  inject: [APP_CONFIG],
  useFactory: (config: AppConfig): DeskModel | null => (config.desk ? new LlmDeskModel(config.desk) : null),
};

/** Worker side: makes one proposal per open exception. */
@Module({
  imports: [deskQueue()],
  providers: [CandidateFinder, ProposalMaker, DeskProcessor, deskModelProvider],
  exports: [ProposalMaker],
})
export class DeskWorkerModule {}

/** The proposal maker without its queue consumer, so a test decides when proposals are made. */
@Module({
  providers: [CandidateFinder, ProposalMaker, deskModelProvider],
  exports: [ProposalMaker],
})
export class DeskRunnerModule {}
