import type { BestAction, Expected, Fault } from './scenario.js';

export type Actual =
  { outcome: 'match'; orderRef: string } | { outcome: 'exception'; type: string } | { outcome: 'pending' };

export interface ScoredLine {
  fault: Fault;
  expected: Expected;
  actual: Actual;
  best: BestAction;
}

const label = (o: Expected | Actual) => (o.outcome === 'exception' ? `exception:${o.type}` : o.outcome);

const isCorrect = (expected: Expected, actual: Actual) =>
  label(expected) === label(actual) &&
  (expected.outcome !== 'match' || (actual.outcome === 'match' && actual.orderRef === expected.orderRef));

export function score(lines: ScoredLine[]) {
  const labels = [...new Set(lines.flatMap((l) => [label(l.expected), label(l.actual)]))].sort();
  const confusion = new Map(labels.map((e) => [e, new Map(labels.map((a) => [a, 0]))]));
  for (const l of lines) {
    const row = confusion.get(label(l.expected))!;
    row.set(label(l.actual), row.get(label(l.actual))! + 1);
  }

  const perLabel = labels.map((name) => {
    const predicted = lines.filter((l) => label(l.actual) === name);
    const actual = lines.filter((l) => label(l.expected) === name);
    const truePositives = predicted.filter((l) => isCorrect(l.expected, l.actual)).length;
    return {
      label: name,
      support: actual.length,
      precision: predicted.length ? truePositives / predicted.length : null,
      recall: actual.length ? truePositives / actual.length : null,
    };
  });

  const matchedWrongly = lines.filter(
    (l) => l.actual.outcome === 'match' && !isCorrect(l.expected, l.actual),
  );
  const exceptions = lines.filter((l) => l.actual.outcome === 'exception');
  return {
    total: lines.length,
    correct: lines.filter((l) => isCorrect(l.expected, l.actual)).length,
    wrongMatches: matchedWrongly.length,
    autoMatched: lines.filter((l) => l.actual.outcome === 'match').length,
    exceptions: exceptions.length,
    // Exceptions a person could clear without new information (match, accept short, flag a
    // duplicate): the exception desk's target.
    resolvableExceptions: exceptions.filter(
      (l) => l.best.action !== 'needs_human' && l.best.action !== 'none',
    ).length,
    labels,
    confusion,
    perLabel,
  };
}

export type Score = ReturnType<typeof score>;

export function formatReport(
  result: Score,
  meta: { seed: number; lines: number; mix: Record<string, number> },
): string {
  const pct = (n: number | null) => (n === null ? 'n/a' : `${(n * 100).toFixed(1)}%`);
  const mix = Object.entries(meta.mix)
    .map(([fault, share]) => `${fault} ${(share * 100).toFixed(0)}%`)
    .join(', ');
  const lines = [
    '# Rules-only baseline',
    '',
    `Synthetic scenario, seed ${meta.seed}, ${meta.lines} remittance lines. Fault mix: ${mix}.`,
    '',
    '| Measure | Value |',
    '|---|---|',
    `| Lines with the expected outcome | ${result.correct} / ${result.total} (${pct(result.correct / result.total)}) |`,
    `| **Wrong matches** | **${result.wrongMatches}** |`,
    `| Matched automatically | ${result.autoMatched} (${pct(result.autoMatched / result.total)}) |`,
    `| Sent to exceptions | ${result.exceptions} |`,
    `| ...of which a person could resolve from the data | ${result.resolvableExceptions} |`,
    '',
    '| Outcome | Support | Precision | Recall |',
    '|---|---|---|---|',
    ...result.perLabel.map((p) => `| ${p.label} | ${p.support} | ${pct(p.precision)} | ${pct(p.recall)} |`),
    '',
    'Confusion matrix (rows: expected, columns: actual)',
    '',
    `| | ${result.labels.join(' | ')} |`,
    `|---|${result.labels.map(() => '---').join('|')}|`,
    ...result.labels.map(
      (e) => `| ${e} | ${result.labels.map((a) => result.confusion.get(e)!.get(a)).join(' | ')} |`,
    ),
    '',
  ];
  return lines.join('\n');
}
