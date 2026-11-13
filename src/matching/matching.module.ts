import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module.js';
import { MatchReversalService } from './match-reversal.service.js';
import { MatchWriterModule } from './match-writer.js';
import { MatchTrigger } from './match-trigger.service.js';
import { MatchProcessor } from './match.processor.js';
import { MatchRunner } from './match.runner.js';
import { matchingQueue } from './matching.queue.js';
import { RemittanceLinesController } from './remittance-lines.controller.js';

/** Lets the API and the ingestion worker request a match run. */
@Module({
  imports: [matchingQueue()],
  providers: [MatchTrigger],
  exports: [MatchTrigger],
})
export class MatchTriggerModule {}

/** Worker side: consumes the matching queue and owns the sweep. */
@Module({
  imports: [matchingQueue(), MatchWriterModule, MatchTriggerModule],
  providers: [MatchRunner, MatchProcessor],
  exports: [MatchRunner],
})
export class MatchingWorkerModule {}

/** HTTP side: undoing a match. */
@Module({
  imports: [MatchWriterModule, LedgerModule],
  controllers: [RemittanceLinesController],
  providers: [MatchReversalService],
})
export class MatchReversalApiModule {}
