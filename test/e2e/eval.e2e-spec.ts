import { mkdir, writeFile } from 'node:fs/promises';
import { DEFAULT_MIX, generateScenario, toCourierACsv, type Line } from '../../src/eval/scenario.js';
import request from 'supertest';
import type { ExceptionCandidates } from '../../src/desk/candidates.js';
import { proposeByRules } from '../../src/desk/rules.js';
import { loadDeskConfig } from '../../src/core/config.js';
import { LlmDeskModel, ModelError, withRetries, type DeskModel } from '../../src/desk/llm.js';
import { PRICES, SpendLimit } from '../../src/desk/pricing.js';
import { PROMPT_VERSION } from '../../src/desk/prompt.js';
import { proposeWithModel, type DeskDecision } from '../../src/desk/proposer.js';
import {
  formatComparisonReport,
  formatDeskReport,
  percentile,
  scoreDesk,
  stratify,
  type DeskCase,
} from '../../src/eval/desk-score.js';
import { formatRetrievalReport, scoreRetrieval, type RetrievalCase } from '../../src/eval/retrieval.js';
import { formatReport, score, type Actual } from '../../src/eval/score.js';
import { api, createTenant, startApp, upload, type TestApp } from './harness.js';

const SEED = 42;
const LINES = 400;

let t: TestApp;
beforeAll(async () => {
  t = await startApp({ workers: false });
});
afterAll(async () => {
  await t?.close();
});

async function ingest(auth: string, csv: string) {
  const res = await upload(t.app, auth, csv, 'courier_a');
  expect(res.status).toBe(202);
  await t.runner.run(res.body.id);
}

async function actualOutcomes(tenantId: string): Promise<Map<string, Actual>> {
  // A combined parcel settles several orders; they are listed sorted, comma-separated.
  const rows = await t.prisma.$queryRaw<
    { natural_key: string; status: string; order_refs: string | null; type: string | null }[]
  >`
    SELECT e.natural_key, e.status, x.type::text AS type,
           (SELECT string_agg(p.order_ref, ',' ORDER BY p.order_ref)
              FROM matches m JOIN expected_payments p ON p.id = m.expected_payment_id
             WHERE m.external_transaction_id = e.id) AS order_refs
    FROM external_transactions e
    LEFT JOIN exceptions x ON x.external_transaction_id = e.id
    WHERE e.tenant_id = ${tenantId}::uuid`;
  return new Map(
    rows.map((r) => [
      r.natural_key,
      r.status === 'matched'
        ? { outcome: 'match', orderRef: r.order_refs! }
        : r.status === 'exception'
          ? { outcome: 'exception', type: r.type! }
          : { outcome: 'pending' },
    ]),
  );
}

const scenario = generateScenario(SEED, LINES);
let tenant: Awaited<ReturnType<typeof createTenant>>;

/** The whole pipeline on the scenario, once: orders, first file, grace period, second file. */
beforeAll(async () => {
  tenant = await createTenant(t.prisma);
  const { tenantId, auth } = tenant;
  const created = await api(t.app, auth).expected(
    scenario.orders.map((o) => ({
      order_ref: o.orderRef,
      counterparty: 'courier_a',
      amount: (Number(o.amount) / 100).toFixed(2),
      currency: 'PKR',
      expected_date: o.expectedDate,
    })),
  );
  expect(created.status).toBe(200);

  await ingest(auth, toCourierACsv(scenario.firstFile, scenario.remittedOn));
  await t.matcher.runTenant(tenantId);

  // Lines still waiting have no order to wait for: move them past the grace period.
  await t.prisma.$executeRaw`
    UPDATE external_transactions SET created_at = now() - interval '73 hours', next_attempt_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND status = 'unmatched'`;
  await t.matcher.runTenant(tenantId);

  await ingest(
    auth,
    toCourierACsv(scenario.secondFile, scenario.remittedOn, 'Courier A statement, second batch'),
  );
  await t.matcher.runTenant(tenantId);
});

const allLines = () => [...scenario.firstFile, ...scenario.secondFile];

describe('rules-only baseline on a labelled synthetic scenario', () => {
  it('gives every line its expected outcome and never matches a line to the wrong order', async () => {
    const actual = await actualOutcomes(tenant.tenantId);
    const result = score(
      allLines().map((l) => ({
        fault: l.fault,
        expected: l.expected,
        best: l.best,
        actual: actual.get(`${l.cpr}|${l.tracking}`) ?? ({ outcome: 'pending' } as const),
      })),
    );

    if (process.env.WRITE_EVAL_REPORT) {
      await mkdir('eval/reports', { recursive: true });
      await writeFile(
        'eval/reports/rules-baseline.md',
        formatReport(result, { seed: SEED, lines: LINES, mix: DEFAULT_MIX }),
      );
    }

    expect(result.wrongMatches).toBe(0);
    expect(result.correct).toBe(LINES);
  });
});

describe('exception desk on the same scenario', () => {
  /** Every exception the matcher left, with its labelled line and the candidates the API offers. */
  let exceptions: { line: Line; candidates: ExceptionCandidates }[];

  beforeAll(async () => {
    const exceptionByLine = new Map(
      (
        await t.prisma.$queryRaw<{ natural_key: string; exception_id: string }[]>`
          SELECT e.natural_key, x.id AS exception_id
          FROM exceptions x JOIN external_transactions e ON e.id = x.external_transaction_id
          WHERE x.tenant_id = ${tenant.tenantId}::uuid`
      ).map((r) => [r.natural_key, r.exception_id]),
    );
    exceptions = [];
    for (const line of allLines()) {
      const exceptionId = exceptionByLine.get(`${line.cpr}|${line.tracking}`);
      if (!exceptionId) continue;
      const res = await request(t.app.getHttpServer())
        .get(`/v1/exceptions/${exceptionId}/candidates`)
        .set('Authorization', tenant.auth);
      expect(res.status).toBe(200);
      exceptions.push({ line, candidates: res.body as ExceptionCandidates });
    }
  });

  it('offers the right order among the candidates for every exception that has one', async () => {
    const cases: RetrievalCase[] = [];
    const noAnswer = { support: 0, withCandidates: 0 };
    for (const { line, candidates } of exceptions) {
      const retrieved = candidates.candidates.map((c) => c.order_ref);
      if (line.best.action === 'manual_match' || line.best.action === 'accept_short') {
        cases.push({ action: line.best.action, truth: line.best.orderRef, retrieved });
      } else if (line.best.action === 'flag_duplicate') {
        cases.push({ action: 'flag_duplicate', truth: line.orderRef, retrieved });
      } else if (line.best.action === 'needs_human') {
        noAnswer.support++;
        if (retrieved.length > 0) noAnswer.withCandidates++;
      }
    }
    const scores = scoreRetrieval(cases);

    if (process.env.WRITE_EVAL_REPORT) {
      await writeFile(
        'eval/reports/candidate-retrieval.md',
        formatRetrievalReport(scores, { seed: SEED, lines: LINES, noAnswer }),
      );
    }

    // Regression gate. A transposed reference names a real order, which ranks first, so the
    // right one is second: retrieval offers both, choosing is the desk's job.
    const all = scores.find((s) => s.action === 'all')!;
    expect(all.support).toBe(133);
    expect(all.top5).toBe(all.support);
  });

  it('rules-only desk: never takes a harmful action', async () => {
    const byId = (c: ExceptionCandidates, id: string | null) =>
      c.candidates.find((x) => x.expected_payment_id === id)?.order_ref ?? null;
    const cases: DeskCase[] = exceptions.map(({ line, candidates }) => {
      const proposal = proposeByRules(candidates);
      return {
        fault: line.fault,
        best: line.best,
        proposed: { action: proposal.action, orderRef: byId(candidates, proposal.expected_payment_id) },
      };
    });
    const result = scoreDesk(cases);

    if (process.env.WRITE_EVAL_REPORT) {
      await writeFile(
        'eval/reports/desk-rules-baseline.md',
        formatDeskReport('Exception desk: rules-only baseline', result, { seed: SEED, lines: LINES }),
      );
    }

    // Regression gate: careful rules are never harmful. They leave transposed references and
    // messy ones the amount cannot settle to a person: the cases an LLM desk would have to win.
    expect(result.rows.at(-1)!.harmful).toBe(0);
    expect(result.decidedCorrectly).toBe(101);
    expect(result.decidable).toBe(133);
  });

  /** A model whose answer is computed from the labelled exception, at no cost. */
  const fakeModel = (answer: (e: { line: Line; candidates: ExceptionCandidates }) => object): DeskModel => ({
    name: 'gpt-6-luna',
    price: PRICES['gpt-6-luna'],
    propose: async (input) => {
      const e = exceptions.find((x) => x.candidates.exception.id === input.exception.id)!;
      return {
        text: JSON.stringify(answer(e)),
        problem: null,
        usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
        latencyMs: 0,
      };
    },
  });

  type Decided = { line: Line; candidates: ExceptionCandidates; decision: DeskDecision };

  async function runModel(model: DeskModel, items = exceptions): Promise<Decided[]> {
    const decided: Decided[] = [];
    for (const e of items) decided.push({ ...e, decision: await proposeWithModel(model, e.candidates) });
    return decided;
  }

  const orderRefOf = (candidates: ExceptionCandidates, id: string | null) =>
    candidates.candidates.find((c) => c.expected_payment_id === id)?.order_ref ?? null;

  const toCases = (decided: Decided[]): DeskCase[] =>
    decided.map(({ line, candidates, decision }) => ({
      fault: line.fault,
      best: line.best,
      proposed: {
        action: decision.proposal.action,
        orderRef: orderRefOf(candidates, decision.proposal.expected_payment_id),
      },
    }));

  it('validation lets every correct answer through: a model that knows the labels scores 133 / 133', async () => {
    const oracle = fakeModel(({ line, candidates }) => {
      const ref =
        line.best.action === 'manual_match' || line.best.action === 'accept_short'
          ? line.best.orderRef
          : line.best.action === 'flag_duplicate'
            ? line.orderRef
            : null;
      const id = candidates.candidates.find((c) => c.order_ref === ref)?.expected_payment_id ?? null;
      return { action: line.best.action, expected_payment_id: id, rationale: 'label' };
    });
    const decided = await runModel(oracle);
    const result = scoreDesk(toCases(decided));

    expect(decided.filter((d) => !d.decision.valid).map((d) => [d.line.fault, d.decision.problems])).toEqual(
      [],
    );
    expect(result.decidedCorrectly).toBe(133);
    expect(result.rows.at(-1)!.harmful).toBe(0);
  });

  it('validation is not enough on its own: always matching the first candidate is still harmful', async () => {
    const naive = fakeModel(({ candidates }) => ({
      action: 'manual_match',
      expected_payment_id: candidates.candidates[0]?.expected_payment_id ?? null,
      rationale: 'first candidate',
    }));
    const decided = await runModel(naive);
    const result = scoreDesk(toCases(decided));

    // Validation rejects most answers (wrong amount, settled order, nothing offered), which then
    // become needs_human. An answer that passes every check can still name the wrong order: all
    // ambiguous lines and every unknown order whose amount an unrelated order shares.
    expect(decided.filter((d) => !d.decision.valid)).toHaveLength(104);
    expect(result.rows.filter((r) => r.harmful > 0).map((r) => [r.fault, r.harmful])).toEqual([
      ['ambiguous', 18],
      ['unknown_order_shared_amount', 13],
      ['all', 31],
    ]);
  });

  const live = process.env.RUN_LLM_EVAL === '1' && (process.env.DESK_PROVIDER ?? 'rules') !== 'rules';

  // Costs money on a paid tier: only on request. LLM_EVAL_LIMIT picks a fixed subset across all
  // faults (the cheap tier); LLM_EVAL_MAX_USD stops the run before the next call once reached. Rate
  // limits are waited out; a spent daily quota stops the run and the report says how many were left.
  it.skipIf(!live)(
    'LLM desk on the same exceptions, compared with the rules (live, opt-in)',
    async () => {
      const config = loadDeskConfig();
      if (!config) throw new Error('DESK_PROVIDER is rules');
      const model = withRetries(new LlmDeskModel(config));
      const effort = config.reasoningEffort;
      const limit = Number(process.env.LLM_EVAL_LIMIT ?? exceptions.length);
      const items = stratify(
        exceptions.map((e) => ({ ...e, fault: e.line.fault })),
        limit,
      );
      const budget = new SpendLimit(Number(process.env.LLM_EVAL_MAX_USD ?? '0.50'));

      const decided: Decided[] = [];
      let stopReason: string | null = null;
      const queue = [...items];
      const worker = async () => {
        while (!stopReason) {
          const e = queue.shift();
          if (!e) return;
          if (budget.exhausted) {
            stopReason = `spend limit $${budget.maxUsd} reached`;
            queue.unshift(e);
            return;
          }
          try {
            const decision = await proposeWithModel(model, e.candidates);
            budget.add(decision.costUsd);
            decided.push({ line: e.line, candidates: e.candidates, decision });
          } catch (err) {
            if (!(err instanceof ModelError)) throw err;
            stopReason = `provider: ${err.message.slice(0, 160)}`;
            queue.unshift(e);
          }
        }
      };
      await Promise.all(Array.from({ length: Number(process.env.LLM_EVAL_CONCURRENCY ?? '1') }, worker));

      const scored = new Set(decided.map((d) => d.candidates.exception.id));
      const rules = scoreDesk(
        items
          .filter((e) => scored.has(e.candidates.exception.id))
          .map(({ line, candidates }) => {
            const proposal = proposeByRules(candidates);
            return {
              fault: line.fault,
              best: line.best,
              proposed: {
                action: proposal.action,
                orderRef: orderRefOf(candidates, proposal.expected_payment_id),
              },
            };
          }),
      );
      const latencies = decided.map((d) => d.decision.latencyMs);
      const report = formatComparisonReport(
        rules,
        scoreDesk(toCases(decided)),
        {
          model: model.name,
          reasoningEffort: effort,
          promptVersion: PROMPT_VERSION,
          calls: decided.reduce((n, d) => n + d.decision.attempts, 0),
          repaired: decided.filter((d) => d.decision.valid && d.decision.attempts > 1).length,
          rejected: decided.filter((d) => !d.decision.valid).length,
          costUsd: budget.spent,
          latencyP50Ms: percentile(latencies, 50),
          latencyP95Ms: percentile(latencies, 95),
          skipped: queue.length,
          stopReason,
        },
        { seed: SEED, lines: LINES },
      );
      await writeFile(`eval/reports/desk-llm-${model.name.replace(/[^\w.-]+/g, '-')}.md`, report);
      expect(decided.length).toBeGreaterThan(0);
    },
    30 * 60_000,
  );
});
