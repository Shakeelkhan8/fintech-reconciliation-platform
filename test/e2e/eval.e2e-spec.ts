import { mkdir, writeFile } from 'node:fs/promises';
import { DEFAULT_MIX, generateScenario, toCourierACsv, type Line } from '../../src/eval/scenario.js';
import request from 'supertest';
import type { ExceptionCandidates } from '../../src/desk/candidates.js';
import { proposeByRules } from '../../src/desk/rules.js';
import { formatDeskReport, scoreDesk, type DeskCase } from '../../src/eval/desk-score.js';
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
});
