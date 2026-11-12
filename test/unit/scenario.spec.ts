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
