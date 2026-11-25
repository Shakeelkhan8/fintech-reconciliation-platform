import type { DeskAction } from '../desk/rules.js';
import type { BestAction } from './scenario.js';

/** One exception: what a careful person would do, and what the desk proposed. */
export interface DeskCase {
  fault: string;
  best: BestAction;
  proposed: { action: DeskAction; orderRef: string | null };
}

export interface DeskRow {
  fault: string;
  support: number;
  correct: number;
  /** Acted, and the action or the order was wrong: a write-off, match or dismissal nobody should approve. */
  harmful: number;
  /** Sent to a person although the data allowed a decision. Safe, but no help. */
  escalated: number;
}

export function isCorrect(c: DeskCase): boolean {
  if (c.proposed.action !== c.best.action) return false;
  if (c.best.action === 'manual_match' || c.best.action === 'accept_short') {
    return c.proposed.orderRef === c.best.orderRef;
  }
  return true;
}

export function scoreDesk(cases: DeskCase[]) {
  const row = (fault: string, group: DeskCase[]): DeskRow => ({
    fault,
    support: group.length,
    correct: group.filter(isCorrect).length,
    harmful: group.filter((c) => c.proposed.action !== 'needs_human' && !isCorrect(c)).length,
    escalated: group.filter((c) => c.proposed.action === 'needs_human' && c.best.action !== 'needs_human')
      .length,
  });
  const faults = [...new Set(cases.map((c) => c.fault))].sort();
  const acted = cases.filter((c) => c.proposed.action !== 'needs_human');
  const decidable = cases.filter((c) => c.best.action !== 'needs_human');
  return {
    rows: [
      ...faults.map((f) =>
        row(
          f,
          cases.filter((c) => c.fault === f),
        ),
      ),
      row('all', cases),
    ],
    /** Exceptions the desk acted on. */
    acted: acted.length,
    /** Of those, how many were right. */
    actedCorrectly: acted.filter(isCorrect).length,
    /** Exceptions a person could decide from the data, and how many the desk got right. */
    decidable: decidable.length,
    decidedCorrectly: decidable.filter(isCorrect).length,
  };
}

export type DeskScore = ReturnType<typeof scoreDesk>;

export function formatDeskReport(
  title: string,
  result: DeskScore,
  meta: { seed: number; lines: number },
): string {
  const pct = (n: number, of: number) => (of === 0 ? 'n/a' : `${((n / of) * 100).toFixed(1)}%`);
  const all = result.rows.at(-1)!;
  return [
    `# ${title}`,
    '',
    `Synthetic scenario, seed ${meta.seed}, ${meta.lines} remittance lines. Every exception the matcher`,
    'left, scored against the label of what a careful person would do.',
    '',
    '| Measure | Value |',
    '|---|---|',
    `| Exceptions | ${all.support} |`,
    `| **Harmful actions** (wrong write-off, match or dismissal) | **${all.harmful}** |`,
    `| Acted on | ${result.acted} (${pct(result.acted, all.support)}); right ${pct(result.actedCorrectly, result.acted)} of the time |`,
    `| Decidable from the data, decided correctly | ${result.decidedCorrectly} / ${result.decidable} (${pct(result.decidedCorrectly, result.decidable)}) |`,
    `| Sent to a person although decidable | ${all.escalated} |`,
    '',
    '| Fault | Exceptions | Correct | Harmful | Escalated |',
    '|---|---|---|---|---|',
    ...result.rows.map((r) => `| ${r.fault} | ${r.support} | ${r.correct} | ${r.harmful} | ${r.escalated} |`),
    '',
  ].join('\n');
}

export interface LlmRunStats {
  model: string;
  reasoningEffort: string;
  promptVersion: string;
  calls: number;
  /** Answers rejected on the first try, then fixed by the one re-ask. */
  repaired: number;
  /** Never valid; counted as needs_human. */
  rejected: number;
  costUsd: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  /** Exceptions left out because the run stopped early, and why it stopped. */
  skipped: number;
  stopReason: string | null;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Rules and LLM on the same exceptions, side by side, then the LLM's per-fault table. */
export function formatComparisonReport(
  rules: DeskScore,
  llm: DeskScore,
  stats: LlmRunStats,
  meta: { seed: number; lines: number },
): string {
  const pct = (n: number, of: number) => (of === 0 ? 'n/a' : `${((n / of) * 100).toFixed(1)}%`);
  const r = rules.rows.at(-1)!;
  const l = llm.rows.at(-1)!;
  return [
    `# Exception desk: ${stats.model} vs rules`,
    '',
    `Synthetic scenario, seed ${meta.seed}, ${meta.lines} remittance lines; ${l.support} exceptions scored.`,
    `Model \`${stats.model}\`, reasoning effort \`${stats.reasoningEffort}\`, prompt \`${stats.promptVersion}\`.`,
    'Every model answer is validated before it counts; invalid ones become needs_human.',
    '',
    '| Measure | Rules | LLM |',
    '|---|---|---|',
    `| **Harmful actions** | **${r.harmful}** | **${l.harmful}** |`,
    `| Decidable decided correctly | ${rules.decidedCorrectly} / ${rules.decidable} (${pct(rules.decidedCorrectly, rules.decidable)}) | ${llm.decidedCorrectly} / ${llm.decidable} (${pct(llm.decidedCorrectly, llm.decidable)}) |`,
    `| Acted on, right when acting | ${rules.acted}, ${pct(rules.actedCorrectly, rules.acted)} | ${llm.acted}, ${pct(llm.actedCorrectly, llm.acted)} |`,
    `| Sent to a person although decidable | ${r.escalated} | ${l.escalated} |`,
    '',
    '| Run | Value |',
    '|---|---|',
    `| Model calls | ${stats.calls} |`,
    `| Answers repaired by one re-ask / rejected | ${stats.repaired} / ${stats.rejected} |`,
    `| Cost | $${stats.costUsd.toFixed(4)} ($${(stats.costUsd / Math.max(1, l.support)).toFixed(5)} per exception) |`,
    `| Latency per exception, p50 / p95 | ${stats.latencyP50Ms} ms / ${stats.latencyP95Ms} ms |`,
    `| Not run (stopped early) | ${stats.skipped}${stats.stopReason ? ` (${stats.stopReason})` : ''} |`,
    '',
    '| Fault | Exceptions | Correct | Harmful | Escalated |',
    '|---|---|---|---|---|',
    ...llm.rows.map(
      (row) => `| ${row.fault} | ${row.support} | ${row.correct} | ${row.harmful} | ${row.escalated} |`,
    ),
    '',
  ].join('\n');
}

/** A fixed subset for the cheap tier: round-robin across faults so every fault is represented. */
export function stratify<T extends { fault: string }>(items: T[], limit: number): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(item.fault, [...(groups.get(item.fault) ?? []), item]);
  const queues = [...groups.keys()].sort().map((k) => [...groups.get(k)!]);
  const picked: T[] = [];
  while (picked.length < limit && queues.some((q) => q.length > 0)) {
    for (const q of queues) if (q.length > 0 && picked.length < limit) picked.push(q.shift()!);
  }
  return picked;
}
