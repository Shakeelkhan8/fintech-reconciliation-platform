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
