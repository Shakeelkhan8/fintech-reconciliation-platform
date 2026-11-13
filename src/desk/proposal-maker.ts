import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { PrismaService } from '../core/prisma.service.js';
import { CandidateFinder, type ExceptionCandidates } from './candidates.js';
import { DESK_MODEL } from './desk.queue.js';
import { ModelError, type DeskModel } from './openai.js';
import { NO_USAGE, type Usage } from './pricing.js';
import { PROMPT_VERSION } from './prompt.js';
import { proposeWithModel } from './proposer.js';
import { proposeByRules, type Proposal } from './rules.js';

interface Made {
  proposal: Proposal;
  source: string;
  promptVersion: string | null;
  valid: boolean;
  attempts: number;
  usage: Usage;
  costUsd: number;
  latencyMs: number;
}

/**
 * Makes the desk's one proposal for an exception (worker side, table owner). The model is
 * called outside any database transaction. It falls back to the rules when no model is
 * configured, today's model budget is spent, or the provider fails. At-least-once: a job that
 * dies after the model call and before the insert pays for that call again.
 */
@Injectable()
export class ProposalMaker {
  private readonly logger = new Logger(ProposalMaker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly candidates: CandidateFinder,
    @Inject(DESK_MODEL) private readonly model: DeskModel | null,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async propose(tenantId: string, exceptionId: string): Promise<'created' | 'exists' | 'resolved'> {
    const existing = await this.prisma.deskProposal.findUnique({
      where: { tenantId_exceptionId: { tenantId, exceptionId } },
      select: { id: true },
    });
    if (existing) return 'exists';

    const input = await this.prisma.$transaction((tx) => this.candidates.find(tx, tenantId, exceptionId));
    if (input.exception.status === 'resolved') return 'resolved';

    const made = await this.make(input);
    const { count } = await this.prisma.deskProposal.createMany({
      data: {
        tenantId,
        exceptionId,
        source: made.source,
        promptVersion: made.promptVersion,
        action: made.proposal.action,
        expectedPaymentId: made.proposal.expected_payment_id,
        rationale: made.proposal.rationale,
        valid: made.valid,
        attempts: made.attempts,
        inputTokens: made.usage.input_tokens,
        outputTokens: made.usage.output_tokens,
        costUsd: made.costUsd,
        latencyMs: made.latencyMs,
        status: made.proposal.action === 'needs_human' ? 'escalated' : 'pending',
      },
      skipDuplicates: true, // a concurrent job got there first
    });
    return count === 1 ? 'created' : 'exists';
  }

  private async make(input: ExceptionCandidates): Promise<Made> {
    const rules = (note?: string): Made => {
      const proposal = proposeByRules(input);
      return {
        proposal: note ? { ...proposal, rationale: `${note}; rules: ${proposal.rationale}` } : proposal,
        source: 'rules',
        promptVersion: null,
        valid: true,
        attempts: 0,
        usage: NO_USAGE,
        costUsd: 0,
        latencyMs: 0,
      };
    };
    if (!this.model) return rules();
    if ((await this.spentTodayUsd()) >= this.config.DESK_DAILY_BUDGET_USD) {
      return rules('daily model budget reached');
    }

    try {
      const decision = await proposeWithModel(this.model, input);
      return {
        proposal: decision.proposal,
        source: this.model.name,
        promptVersion: PROMPT_VERSION,
        valid: decision.valid,
        attempts: decision.attempts,
        usage: decision.usage,
        costUsd: decision.costUsd,
        latencyMs: decision.latencyMs,
      };
    } catch (err) {
      if (!(err instanceof ModelError)) throw err;
      this.logger.warn({ msg: 'desk model failed, using the rules', error: err.message });
      return rules('model unavailable');
    }
  }

  /**
   * Model spend since midnight UTC, across tenants. Concurrent jobs can each pass this check, so
   * the cap can be exceeded by at most one call per worker.
   */
  private async spentTodayUsd(): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ spent: string }[]>`
      SELECT coalesce(sum(cost_usd), 0)::text AS spent FROM desk_proposals
      WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
    return Number(row.spent);
  }
}
