/** A labelled exception whose right order is known, and the order refs retrieval returned for it. */
export interface RetrievalCase {
  action: 'manual_match' | 'accept_short' | 'flag_duplicate';
  truth: string;
  retrieved: string[];
}

export interface RetrievalScore {
  action: string;
  support: number;
  top1: number;
  top5: number;
}

/** Recall at 1 and at 5: how often the right order is first, or anywhere in the list. */
export function scoreRetrieval(cases: RetrievalCase[]): RetrievalScore[] {
  const groups = new Map<string, RetrievalCase[]>();
  for (const c of cases) groups.set(c.action, [...(groups.get(c.action) ?? []), c]);
  const rows = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([action, group]) => row(action, group));
  return [...rows, row('all', cases)];
}

function row(action: string, cases: RetrievalCase[]): RetrievalScore {
  return {
    action,
    support: cases.length,
    top1: cases.filter((c) => c.retrieved[0] === c.truth).length,
    top5: cases.filter((c) => c.retrieved.slice(0, 5).includes(c.truth)).length,
  };
}

export function formatRetrievalReport(
  scores: RetrievalScore[],
  meta: { seed: number; lines: number; noAnswer: { support: number; withCandidates: number } },
): string {
  const pct = (n: number, of: number) => (of === 0 ? 'n/a' : `${((n / of) * 100).toFixed(1)}%`);
  return [
    '# Candidate retrieval (trigram + exact amount)',
    '',
    `Synthetic scenario, seed ${meta.seed}, ${meta.lines} remittance lines. For each exception whose right`,
    'order is known from the labels, is that order among the candidates offered to the desk?',
    '',
    '| Best action | Support | Recall@1 | Recall@5 |',
    '|---|---|---|---|',
    ...scores.map(
      (s) => `| ${s.action} | ${s.support} | ${pct(s.top1, s.support)} | ${pct(s.top5, s.support)} |`,
    ),
    '',
    `Exceptions with no right order (best action needs_human): ${meta.noAnswer.support}, of which`,
    `${meta.noAnswer.withCandidates} still get candidates. Those are distractors the desk must not pick.`,
    '',
  ].join('\n');
}
