import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module.js';
import { MatchTriggerModule } from '../matching/matching.module.js';
import { ExpectedPaymentsController } from './expected-payments.controller.js';
import { ExpectedPaymentsService } from './expected-payments.service.js';

@Module({
  imports: [LedgerModule, MatchTriggerModule],
  controllers: [ExpectedPaymentsController],
  providers: [ExpectedPaymentsService],
})
export class ExpectedPaymentsApiModule {}
