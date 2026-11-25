import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { MatchProcessor } from '../../src/matching/match.processor.js';
import { MAX_ROWS_PER_RUN, MatchRunner } from '../../src/matching/match.runner.js';
import { MatchTrigger } from '../../src/matching/match-trigger.service.js';
import { MATCHING_QUEUE, SWEEP_SCHEDULER_ID } from '../../src/matching/matching.queue.js';
import { api, createTenant, seedExternal, startApp, type TestApp } from './harness.js';

let t: TestApp;
let queue: Queue;
beforeAll(async () => {
  t = await startApp();
  queue = t.worker.get<Queue>(getQueueToken(MATCHING_QUEUE));
  // No sweep: it would rescue lost work within a minute and hide what these tests check.
  await queue.removeJobScheduler(SWEEP_SCHEDULER_ID);
});
afterAll(async () => {
  await t?.worker.get(MatchProcessor).onModuleInit(); // put the sweep back
  await t?.close();
});
afterEach(() => vi.restoreAllMocks());

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const order = (ref: string) => ({
  order_ref: ref,
  counterparty: 'courier_a',
  amount: '100.00',
  currency: 'PKR',
  expected_date: '2026-11-05',
});

describe('match triggers', () => {
  it('are not lost when they arrive while that tenant is already being matched', async () => {
    const tenant = await createTenant(t.prisma);
    const runner = t.worker.get(MatchRunner);
    const runTenant = runner.runTenant.bind(runner);

    // The first run finds nothing, then stays active until released: the window in which a
    // trigger for the same tenant used to be dropped.
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    // Counted when a run starts: a run can commit the match before it returns.
    vi.spyOn(runner, 'runTenant').mockImplementation(async (tenantId) => {
      const call = tenantId === tenant.tenantId ? ++calls : 0;
      const result = await runTenant(tenantId);
      if (call === 1) {
        entered();
        await held;
      }
      return result;
    });

    await t.worker.get(MatchTrigger).trigger(tenant.tenantId);
    await inside;
    const [line] = await seedExternal(t.prisma, tenant.tenantId, [{ reference: 'ORD-1', gross: 10000n }]);
    expect((await api(t.app, tenant.auth).expected([order('ORD-1')])).status).toBe(200); // triggers again
    release();

    await until(
      async () =>
        (await t.prisma.externalTransaction.findUniqueOrThrow({ where: { id: line } })).status === 'matched',
      'the line to be matched by a follow-up run',
    );
    expect(calls).toBe(2);
  });

  it('a run that stops at its row limit queues the next one', async () => {
    const tenant = await createTenant(t.prisma);
    const runner = t.worker.get(MatchRunner);
    const runTenant = runner.runTenant.bind(runner);
    let calls = 0;
    vi.spyOn(runner, 'runTenant').mockImplementation(async (tenantId) => {
      const result = await runTenant(tenantId);
      if (tenantId !== tenant.tenantId) return result;
      calls++;
      return calls === 1 ? { ...result, deferred: MAX_ROWS_PER_RUN } : result; // as if it hit the limit
    });

    await t.worker.get(MatchTrigger).trigger(tenant.tenantId);
    await until(async () => calls >= 2, 'a second run');
  });
});
