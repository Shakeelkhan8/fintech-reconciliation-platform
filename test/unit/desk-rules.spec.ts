import type { Candidate, ExceptionCandidates } from '../../src/desk/candidates.js';
import { proposeByRules } from '../../src/desk/rules.js';

const candidate = (ref: string, fields: Partial<Candidate> = {}): Candidate => ({
  expected_payment_id: `id-${ref}`,
  order_ref: ref,
  amount: '100.00',
  expected_date: '2026-11-05',
  status: 'open',
  settled_by_line_id: null,
  reference_similarity: 0,
  amount_difference: '0.00',
  days_apart: 1,
  ...fields,
});

const exception = (type: string, reference: string | null, candidates: Candidate[]): ExceptionCandidates => ({
  exception: { id: 'x', type, status: 'open' },
  line: {
    id: 'l',
    reference,
    counterparty: 'courier_a',
    gross: '100.00',
    fee: '5.00',
    value_date: '2026-11-06',
  },
  candidates,
});

describe('proposeByRules', () => {
  it('flags a duplicate only when the settled order has the same amount', () => {
    const settled = candidate('ORD-1', {
      status: 'reconciled',
      settled_by_line_id: 'l0',
      reference_similarity: 1,
    });
    expect(proposeByRules(exception('already_reconciled', 'ORD-1', [settled]))).toMatchObject({
      action: 'flag_duplicate',
      expected_payment_id: 'id-ORD-1',
    });
    const reused = { ...settled, amount_difference: '-25.00' };
    expect(proposeByRules(exception('already_reconciled', 'ORD-1', [reused])).action).toBe('needs_human');
  });

  it('accepts a short payment of the referenced order only when no other open order has the amount', () => {
    const named = candidate('ORD-1', { reference_similarity: 1, amount_difference: '12.00' });
    expect(proposeByRules(exception('amount_mismatch', 'ORD-1', [named]))).toMatchObject({
      action: 'accept_short',
      expected_payment_id: 'id-ORD-1',
    });
    const exactElsewhere = candidate('ORD-2');
    expect(proposeByRules(exception('amount_mismatch', 'ORD-1', [named, exactElsewhere])).action).toBe(
      'needs_human',
    );
    const overpaid = { ...named, amount_difference: '-3.00' };
    expect(proposeByRules(exception('amount_mismatch', 'ORD-1', [overpaid])).action).toBe('needs_human');
  });

  it('matches an unmatched line only to the one open order with the amount and a similar reference', () => {
    const similar = candidate('ORD-100234', { reference_similarity: 0.62 });
    expect(proposeByRules(exception('unmatched_remittance', 'ORD-10024', [similar]))).toMatchObject({
      action: 'manual_match',
      expected_payment_id: 'id-ORD-100234',
    });
    const unlike = { ...similar, reference_similarity: 0.3 };
    expect(proposeByRules(exception('unmatched_remittance', 'COD#100234', [unlike])).action).toBe(
      'needs_human',
    );
    const two = [similar, candidate('ORD-100299', { reference_similarity: 0.6 })];
    expect(proposeByRules(exception('unmatched_remittance', 'ORD-10024', two)).action).toBe('needs_human');
    expect(proposeByRules(exception('unmatched_remittance', 'ORD-1', [])).action).toBe('needs_human');
  });

  it('leaves ambiguous lines and anything without a line to a person', () => {
    const tie = [candidate('ORD-A'), candidate('ORD-B')];
    expect(proposeByRules(exception('ambiguous_match', null, tie)).action).toBe('needs_human');
    expect(proposeByRules({ ...exception('returned_order', 'ORD-1', []), line: null }).action).toBe(
      'needs_human',
    );
  });
});
