import { parseMoneyMinor } from '../core/money.js';
import type { Candidate, ExceptionCandidates } from './candidates.js';

/**
 * The closed list of what the desk may propose. Each maps to an existing resolution, so a
 * person's approval goes through the same audited resolve flow:
 * manual_match -> manual_match, accept_short -> accept_short, flag_duplicate -> dismiss.
 */
export const DESK_ACTIONS = ['manual_match', 'accept_short', 'flag_duplicate', 'needs_human'] as const;
export type DeskAction = (typeof DESK_ACTIONS)[number];

export interface Proposal {
  action: DeskAction;
  /** Required for manual_match and accept_short; must be one of the candidates offered. */
  expected_payment_id: string | null;
  rationale: string;
}

const minor = (amount: string) => parseMoneyMinor(amount)!;
const needsHuman = (rationale: string): Proposal => ({
  action: 'needs_human',
  expected_payment_id: null,
  rationale,
});

/** Similarity above which a different-looking reference is trusted to name the same order. */
export const SIMILAR_REFERENCE = 0.5;

/**
 * The rules-only desk: careful, deterministic heuristics an engineer would write. It acts
 * only when one reading of the evidence is clear, and otherwise asks a person. It is the
 * baseline the LLM desk has to beat without adding harmful actions.
 */
export function proposeByRules({ exception, line, candidates }: ExceptionCandidates): Proposal {
  if (!line) return needsHuman('no remittance line');
  const exactRef = candidates.find((c) => c.order_ref === line.reference);
  const sameAmountOpen = candidates.filter((c) => c.status === 'open' && minor(c.amount_difference) === 0n);

  switch (exception.type) {
    case 'already_reconciled': {
      if (exactRef?.status === 'reconciled' && minor(exactRef.amount_difference) === 0n) {
        return {
          action: 'flag_duplicate',
          expected_payment_id: exactRef.expected_payment_id,
          rationale: `${exactRef.order_ref} was already settled by another line for the same amount`,
        };
      }
      return needsHuman('the referenced order is settled but the amount differs: not a plain duplicate');
    }
    case 'amount_mismatch': {
      if (exactRef?.status !== 'open' || minor(exactRef.amount_difference) <= 0n) {
        return needsHuman('not a short payment of the referenced order');
      }
      if (sameAmountOpen.length > 0) return needsHuman(ambiguity(sameAmountOpen));
      return {
        action: 'accept_short',
        expected_payment_id: exactRef.expected_payment_id,
        rationale: `${exactRef.order_ref} short by ${exactRef.amount_difference}; no other order has the remitted amount`,
      };
    }
    case 'unmatched_remittance': {
      if (sameAmountOpen.length !== 1) {
        return needsHuman(
          sameAmountOpen.length === 0 ? 'no open order has the remitted amount' : ambiguity(sameAmountOpen),
        );
      }
      const [only] = sameAmountOpen;
      if (only.reference_similarity < SIMILAR_REFERENCE) {
        return needsHuman(`only ${only.order_ref} has the amount, but its reference is not similar enough`);
      }
      return {
        action: 'manual_match',
        expected_payment_id: only.expected_payment_id,
        rationale: `${only.order_ref} is the only open order with the amount, and its reference is similar`,
      };
    }
    default:
      return needsHuman(`no rule for ${exception.type}`);
  }
}

function ambiguity(orders: Candidate[]): string {
  return `another open order has exactly the remitted amount: ${orders.map((o) => o.order_ref).join(', ')}`;
}
