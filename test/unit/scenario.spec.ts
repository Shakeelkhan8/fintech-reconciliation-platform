import { Readable } from 'node:stream';
import { generateScenario, toCourierACsv } from '../../src/eval/scenario.js';
import { score } from '../../src/eval/score.js';
import { parseCourierA } from '../../src/ingestion/formats/courier-a.js';

describe('generateScenario', () => {
  it('is reproducible from its seed', () => {
    const a = generateScenario(42, 200);
    const b = generateScenario(42, 200);
    const c = generateScenario(43, 200);

    expect(toCourierACsv(a.firstFile, a.remittedOn)).toBe(toCourierACsv(b.firstFile, b.remittedOn));
    expect(toCourierACsv(a.firstFile, a.remittedOn)).not.toBe(toCourierACsv(c.firstFile, c.remittedOn));
  });

  it('injects every fault and writes files the courier_a parser accepts without errors', async () => {
    const scenario = generateScenario(42, 400);
    const lines = [...scenario.firstFile, ...scenario.secondFile];
    expect(lines).toHaveLength(400);
    expect(new Set(lines.map((l) => l.fault))).toEqual(
      new Set([
        'clean',
        'no_reference',
        'short_pay',
        'duplicate',
        'unknown_order',
        'typo_reference',
        'ambiguous',
        'combined_parcel',
        'messy_reference',
        'transposed_reference',
        'conflicting_amount',
        'reused_reference',
        'messy_reference_shared_amount',
        'unknown_order_shared_amount',
      ]),
    );

    const kinds: string[] = [];
    for await (const r of parseCourierA(
      Readable.from([toCourierACsv(scenario.firstFile, scenario.remittedOn)]),
    )) {
      kinds.push(r.kind);
    }
    expect(kinds.every((k) => k === 'row')).toBe(true);
  });
});

describe('the hard faults have the shape their labels claim', () => {
  const scenario = generateScenario(42, 400);
  const lines = [...scenario.firstFile, ...scenario.secondFile];
  const orders = new Map(scenario.orders.map((o) => [o.orderRef, o]));
  const of = (fault: string) => lines.filter((l) => l.fault === fault);

  it('never repeats an order ref', () => {
    expect(orders.size).toBe(scenario.orders.length);
  });

  it('messy references name no real order but carry the right amount', () => {
    expect(of('messy_reference').length).toBeGreaterThan(0);
    for (const l of of('messy_reference')) {
      expect(orders.has(l.orderRef)).toBe(false);
      if (l.best.action !== 'manual_match') throw new Error('label');
      expect(orders.get(l.best.orderRef)!.amount).toBe(l.gross);
    }
  });

  it('a transposed reference names a real, larger order; the amount is exactly the right one', () => {
    expect(of('transposed_reference').length).toBeGreaterThan(0);
    for (const l of of('transposed_reference')) {
      if (l.best.action !== 'manual_match') throw new Error('label');
      const named = orders.get(l.orderRef)!;
      const right = orders.get(l.best.orderRef)!;
      expect(named.amount).toBeGreaterThan(l.gross);
      expect(right.amount).toBe(l.gross);
      const swapped = right.orderRef.slice(0, -2) + right.orderRef.at(-1) + right.orderRef.at(-2);
      expect(l.orderRef).toBe(swapped);
      expect(l.orderRef).not.toBe(right.orderRef);
    }
  });

  it('a shared amount belongs to two orders, or to one unrelated order for an unknown ref', () => {
    expect(of('messy_reference_shared_amount').length).toBeGreaterThan(0);
    for (const l of of('messy_reference_shared_amount')) {
      expect(scenario.orders.filter((o) => o.amount === l.gross)).toHaveLength(2);
    }
    expect(of('unknown_order_shared_amount').length).toBeGreaterThan(0);
    for (const l of of('unknown_order_shared_amount')) {
      expect(orders.has(l.orderRef)).toBe(false);
      expect(scenario.orders.filter((o) => o.amount === l.gross)).toHaveLength(1);
    }
  });

  it('a conflicting amount is exactly another order’s, below the named one', () => {
    expect(of('conflicting_amount').length).toBeGreaterThan(0);
    for (const l of of('conflicting_amount')) {
      expect(orders.get(l.orderRef)!.amount).toBeGreaterThan(l.gross);
      expect(scenario.orders.filter((o) => o.amount === l.gross)).toHaveLength(1);
    }
  });
});

describe('score', () => {
  it('counts a match to the wrong order as a wrong match, not a correct one', () => {
    const result = score([
      {
        fault: 'clean',
        expected: { outcome: 'match', orderRef: 'ORD-1' },
        actual: { outcome: 'match', orderRef: 'ORD-1' },
        best: { action: 'none' },
      },
      {
        fault: 'no_reference',
        expected: { outcome: 'match', orderRef: 'ORD-2' },
        actual: { outcome: 'match', orderRef: 'ORD-3' },
        best: { action: 'none' },
      },
      {
        fault: 'typo_reference',
        expected: { outcome: 'exception', type: 'unmatched_remittance' },
        actual: { outcome: 'exception', type: 'unmatched_remittance' },
        best: { action: 'manual_match', orderRef: 'ORD-4' },
      },
    ]);

    expect(result).toMatchObject({
      total: 3,
      correct: 2,
      wrongMatches: 1,
      autoMatched: 2,
      resolvableExceptions: 1,
    });
    expect(result.perLabel.find((p) => p.label === 'match')).toMatchObject({ precision: 0.5, recall: 0.5 });
  });
});
