import type { ExceptionCandidates } from './candidates.js';
import { DESK_ACTIONS } from './rules.js';

/** Bump when the instructions or the input shape change, so results stay comparable. */
export const PROMPT_VERSION = 'desk-v1';

export const INSTRUCTIONS = `You review one reconciliation exception for a cash-on-delivery merchant. A courier
remitted a line that the deterministic matcher could not settle. You see the line and the
candidate orders retrieved for it. Choose exactly one action:

- manual_match: the line pays one candidate order in full. Only when the remitted gross equals
  that order's amount (amount_difference 0.00), the reference identifies that order (allowing
  for typos, swapped digits or formatting), and no other candidate fits as well.
- accept_short: the line is a short payment of the order its reference names exactly
  (exception type amount_mismatch), and nothing suggests it paid a different order.
- flag_duplicate: the line repeats a remittance already settled for the same order and the
  same amount (exception type already_reconciled, candidate status reconciled).
- needs_human: anything else, including whenever two readings are plausible.

A wrong match or write-off costs real money; sending a case to a person costs minutes. When in
doubt, choose needs_human. Use only expected_payment_id values from the candidates (null for
flag_duplicate is not allowed: give the settled order; null for needs_human). In the
rationale, cite the order refs and amounts you relied on, in one or two sentences.`;

/** The model sees exactly what a person sees on the candidates endpoint. */
export function renderInput(input: ExceptionCandidates, feedback?: string): string {
  const data = JSON.stringify(input, null, 2);
  return feedback ? `${data}\n\n${feedback}` : data;
}

/**
 * Strict structured output. The id can only be one of the offered candidates (or null), so the
 * model cannot name an order it was not shown; the server still validates the rest.
 */
export function proposalSchema(input: ExceptionCandidates) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'expected_payment_id', 'rationale'],
    properties: {
      action: { type: 'string', enum: [...DESK_ACTIONS] },
      expected_payment_id: {
        type: ['string', 'null'],
        enum: [...input.candidates.map((c) => c.expected_payment_id), null],
      },
      rationale: { type: 'string' },
    },
  };
}
