import { z } from 'zod';
import { parseMoneyMinor } from '../core/money.js';
import type { ExceptionCandidates } from './candidates.js';
import { DESK_ACTIONS, type Proposal } from './rules.js';

const shape = z.object({
  action: z.enum(DESK_ACTIONS),
  expected_payment_id: z.string().nullable(),
  rationale: z.string().trim().min(1).max(2000),
});

export type Validation = { ok: true; proposal: Proposal } | { ok: false; reason: string };

/**
 * Accepts a proposal only if the existing resolve flow could carry it out as stated: the right
 * exception type, an order that was offered and is in the right state, and amounts that fit.
 * The model's output is untrusted input, whatever the schema promised.
 */
export function validateProposal(raw: unknown, input: ExceptionCandidates): Validation {
  const parsed = shape.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: `not a proposal: ${parsed.error.issues[0].message}` };
  const proposal = parsed.data;
  const { exception } = input;

  if (proposal.action === 'needs_human') {
    return { ok: true, proposal: { ...proposal, expected_payment_id: null } };
  }
  const candidate = input.candidates.find((c) => c.expected_payment_id === proposal.expected_payment_id);
  if (!candidate) return { ok: false, reason: `${proposal.action} must name one of the offered candidates` };
  const difference = parseMoneyMinor(candidate.amount_difference)!;

  switch (proposal.action) {
    case 'manual_match':
      if (candidate.status !== 'open') return { ok: false, reason: `${candidate.order_ref} is not open` };
      if (difference !== 0n) {
        return {
          ok: false,
          reason: `the remitted gross differs from ${candidate.order_ref} by ${candidate.amount_difference}`,
        };
      }
      break;
    case 'accept_short':
      if (exception.type !== 'amount_mismatch') {
        return { ok: false, reason: 'accept_short applies only to amount_mismatch exceptions' };
      }
      if (candidate.status !== 'open') return { ok: false, reason: `${candidate.order_ref} is not open` };
      // The resolve flow writes off against the order the reference names, so it must be that one.
      if (candidate.order_ref !== input.line?.reference) {
        return { ok: false, reason: `accept_short must name the referenced order ${input.line?.reference}` };
      }
      if (difference <= 0n) {
        return { ok: false, reason: `the line does not short-pay ${candidate.order_ref}` };
      }
      break;
    case 'flag_duplicate':
      if (exception.type !== 'already_reconciled') {
        return { ok: false, reason: 'flag_duplicate applies only to already_reconciled exceptions' };
      }
      if (candidate.status !== 'reconciled') {
        return { ok: false, reason: `${candidate.order_ref} is not settled, so this is not a duplicate` };
      }
      break;
  }
  return { ok: true, proposal };
}
