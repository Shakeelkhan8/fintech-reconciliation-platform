import type { ExceptionCandidates } from './candidates.js';
import type { DeskModel } from './openai.js';
import { addUsage, costUsd, NO_USAGE, type Usage } from './pricing.js';
import type { Proposal } from './rules.js';
import { validateProposal } from './validate.js';

export interface DeskDecision {
  proposal: Proposal;
  /** False when the model never produced an acceptable proposal; the proposal is then needs_human. */
  valid: boolean;
  attempts: number;
  problems: string[];
  usage: Usage;
  costUsd: number;
  latencyMs: number;
}

const MAX_ATTEMPTS = 2;

/**
 * Asks the model, validates the answer, and re-asks once with the reason if it was rejected.
 * Anything still invalid becomes needs_human: the desk never passes on an unchecked proposal.
 */
export async function proposeWithModel(model: DeskModel, input: ExceptionCandidates): Promise<DeskDecision> {
  const problems: string[] = [];
  let usage = NO_USAGE;
  let latencyMs = 0;
  let feedback: string | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const call = await model.propose(input, feedback);
    usage = addUsage(usage, call.usage);
    latencyMs += call.latencyMs;

    let problem = call.problem;
    if (!problem) {
      const result = validateProposal(parseJson(call.text!), input);
      if (result.ok) {
        return {
          proposal: result.proposal,
          valid: true,
          attempts: attempt,
          problems,
          usage,
          costUsd: costUsd(model.name, usage),
          latencyMs,
        };
      }
      problem = result.reason;
    }
    problems.push(problem);
    feedback = `Your previous answer was rejected: ${problem}. Answer again with a valid proposal.`;
  }

  return {
    proposal: {
      action: 'needs_human',
      expected_payment_id: null,
      rationale: `model proposal rejected: ${problems.at(-1)}`,
    },
    valid: false,
    attempts: MAX_ATTEMPTS,
    problems,
    usage,
    costUsd: costUsd(model.name, usage),
    latencyMs,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
