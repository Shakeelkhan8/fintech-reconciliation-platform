import { mkdir, writeFile } from 'node:fs/promises';
import { DEFAULT_MIX, generateScenario, toCourierACsv } from '../../src/eval/scenario.js';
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

describe('rules-only baseline on a labelled synthetic scenario', () => {
  it('gives every line its expected outcome and never matches a line to the wrong order', async () => {
    const scenario = generateScenario(SEED, LINES);
    const { tenantId, auth } = await createTenant(t.prisma);
    const http = api(t.app, auth);

    const created = await http.expected(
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

    const actual = await actualOutcomes(tenantId);
    const lines = [...scenario.firstFile, ...scenario.secondFile].map((l) => ({
      fault: l.fault,
      expected: l.expected,
      best: l.best,
      actual: actual.get(`${l.cpr}|${l.tracking}`) ?? ({ outcome: 'pending' } as const),
    }));
    const result = score(lines);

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
