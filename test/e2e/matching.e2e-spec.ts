import { LedgerService } from '../../src/ledger/ledger.service.js';
import { MatchWriter } from '../../src/matching/match-writer.js';
import { createTenant, api, seedExternal, startApp, type TestApp } from './harness.js';

/** No queue workers: each test runs the matcher itself, so outcomes are deterministic. */
let t: TestApp;
beforeAll(async () => {
  t = await startApp({ workers: false });
});
afterAll(async () => {
  await t?.close();
});

const expected = (
  order_ref: string,
  amount: string,
  expected_date = '2026-11-05',
  counterparty = 'courier_a',
) => ({
  order_ref,
  counterparty,
  amount,
  currency: 'PKR',
  expected_date,
});

async function tenantWithApi() {
  const tenant = await createTenant(t.prisma);
  return { ...tenant, http: api(t.app, tenant.auth) };
}

const statusOf = (id: string) =>
  t.prisma.externalTransaction.findUniqueOrThrow({
    where: { id },
    select: { status: true, nextAttemptAt: true },
  });

const balance = async (http: ReturnType<typeof api>, code: string) => {
  const res = await http.balance(code);
  return res.status === 200 ? res.body.balance : `HTTP ${res.status}`;
};

describe('expected payments API', () => {
  it('stores payments and posts Dr receivable / Cr sales for each', async () => {
    const { http } = await tenantWithApi();

    const res = await http.expected([expected(' ord-1 ', '100.00'), expected('ORD-2', '250.50')]);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 2, unchanged: 0 });
    expect(await balance(http, 'receivable:courier_a')).toBe('350.50');
    expect(await balance(http, 'sales:cod')).toBe('-350.50');
  });

  it('is idempotent for identical data and rejects the whole batch on conflicting data', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-1', '100.00')]);

    const same = await http.expected([expected('ORD-1', '100.00')]);
    expect(same.body).toEqual({ created: 0, unchanged: 1 });

    const conflicting = await http.expected([expected('ORD-NEW', '5.00'), expected('ORD-1', '999.00')]);
    expect(conflicting.status).toBe(409);
    expect(conflicting.body.error).toMatchObject({
      code: 'conflict',
      details: { conflicts: [{ counterparty: 'courier_a', order_ref: 'ORD-1' }] },
    });

    // ORD-NEW was rolled back with the rest of the batch; the ledger saw one posting only.
    expect(await t.prisma.expectedPayment.count({ where: { tenantId } })).toBe(1);
    expect(await balance(http, 'receivable:courier_a')).toBe('100.00');
  });

  it('rejects bad amounts, a foreign currency and oversized batches with 400', async () => {
    const { http } = await tenantWithApi();
    for (const amount of ['0', '-5.00', '1.005', '1e3']) {
      expect((await http.expected([expected('ORD-1', amount)])).status).toBe(400);
    }
    expect((await http.expected([{ ...expected('ORD-1', '1.00'), currency: 'USD' }])).status).toBe(400);
    expect(
      (await http.expected(Array.from({ length: 1001 }, (_, i) => expected(`O-${i}`, '1.00')))).status,
    ).toBe(400);
  });

  it('accepts a full batch of 1,000 items (the body limit fits the documented maximum)', async () => {
    const { http } = await tenantWithApi();
    const res = await http.expected(
      Array.from({ length: 1000 }, (_, i) => expected(`ORDER-REF-${i}`, '1234.56')),
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 1000, unchanged: 0 });
  });
});

describe('matcher', () => {
  it('pass 1: matches on reference and amount, and the receivable clears to zero', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-1', '100.00')]);
    const [ext] = await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-1', gross: 10000n, fee: 1250n }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 1, exception: 0, deferred: 0, posted: 0 });

    expect((await statusOf(ext)).status).toBe('matched');
    expect(await t.prisma.match.findFirstOrThrow({ where: { tenantId } })).toMatchObject({
      pass: 1,
      amountMinor: 10000n,
    });
    expect(await balance(http, 'receivable:courier_a')).toBe('0.00');
    expect(await balance(http, 'bank')).toBe('87.50');
    expect(await balance(http, 'fees:courier_a')).toBe('12.50');
  });

  it('a second run changes nothing (no due rows, no new postings)', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-1', '100.00')]);
    await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-1', gross: 10000n }]);
    await t.matcher.runTenant(tenantId);
    const postings = await t.prisma.ledgerTransaction.count({ where: { tenantId } });

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 0, deferred: 0, posted: 0 });
    expect(await t.prisma.ledgerTransaction.count({ where: { tenantId } })).toBe(postings);
  });

  it('pass 1: a reference with a different amount becomes amount_mismatch and posts nothing', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-1', '100.00')]);
    const [ext] = await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-1', gross: 9000n }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 1, deferred: 0, posted: 0 });

    expect((await statusOf(ext)).status).toBe('exception');
    expect(await t.prisma.reconException.findFirstOrThrow({ where: { tenantId } })).toMatchObject({
      type: 'amount_mismatch',
      status: 'open',
      details: { expected: '100.00', remitted: '90.00', currency: 'PKR' },
    });
    expect(await balance(http, 'receivable:courier_a')).toBe('100.00');
    expect(await t.prisma.expectedPayment.findFirstOrThrow({ where: { tenantId } })).toMatchObject({
      status: 'open',
    });
  });

  it('pass 1: a second remittance for an already reconciled order becomes already_reconciled', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-1', '100.00')]);
    await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-1', gross: 10000n }]);
    await t.matcher.runTenant(tenantId);
    await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-1', gross: 10000n }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 1, deferred: 0, posted: 0 });
    expect((await t.prisma.reconException.findFirstOrThrow({ where: { tenantId } })).type).toBe(
      'already_reconciled',
    );
    expect(await balance(http, 'bank')).toBe('100.00'); // paid once, not twice
  });

  it('pass 1: an unknown reference waits for the order, and loading the order makes it due at once', async () => {
    const { tenantId, http } = await tenantWithApi();
    const [ext, unrelated] = await seedExternal(t.prisma, tenantId, [
      { reference: 'ORD-LATE', gross: 5000n },
      { reference: 'ORD-STILL-MISSING', gross: 7000n },
    ]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 0, deferred: 2, posted: 0 });
    const deferred = await statusOf(ext);
    expect(deferred.status).toBe('unmatched');
    expect(deferred.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);

    await http.expected([expected('ORD-LATE', '50.00')]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 1, exception: 0, deferred: 0, posted: 0 });
    // A line whose order is still missing keeps waiting; it is not retried for nothing.
    expect((await statusOf(unrelated)).nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
  });

  it('after the 72 h grace period an unmatched line becomes unmatched_remittance', async () => {
    const { tenantId } = await tenantWithApi();
    await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-NEVER', gross: 5000n, ageHours: 73 }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 1, deferred: 0, posted: 0 });
    expect((await t.prisma.reconException.findFirstOrThrow({ where: { tenantId } })).type).toBe(
      'unmatched_remittance',
    );
  });

  it('pass 2: a line without reference matches the single open payment with that amount in the window', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([
      expected('ORD-IN', '50.00', '2026-11-05'),
      expected('ORD-TOO-OLD', '50.00', '2026-10-01'), // outside the 14-day window
      expected('ORD-OTHER-AMOUNT', '51.00', '2026-11-06'),
    ]);
    await seedExternal(t.prisma, tenantId, [{ reference: null, gross: 5000n, valueDate: '2026-11-12' }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 1, exception: 0, deferred: 0, posted: 0 });
    const match = await t.prisma.match.findFirstOrThrow({
      where: { tenantId },
      include: { expectedPayment: true },
    });
    expect([match.pass, match.expectedPayment.orderRef]).toEqual([2, 'ORD-IN']);
  });

  it('pass 2: two equally good candidates become ambiguous_match and nothing is matched', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-A', '50.00', '2026-11-05'), expected('ORD-B', '50.00', '2026-11-06')]);
    await seedExternal(t.prisma, tenantId, [{ reference: null, gross: 5000n }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 1, deferred: 0, posted: 0 });
    const exception = await t.prisma.reconException.findFirstOrThrow({ where: { tenantId } });
    expect(exception.type).toBe('ambiguous_match');
    expect(exception.details).toMatchObject({ candidate_count: 2 });
    expect(await t.prisma.expectedPayment.count({ where: { tenantId, status: 'open' } })).toBe(2);
  });

  it('lines in another currency or with zero gross become unsupported_line', async () => {
    const { tenantId } = await tenantWithApi();
    await seedExternal(t.prisma, tenantId, [
      { reference: 'ORD-1', gross: 5000n, currency: 'USD' },
      { reference: 'ORD-2', gross: 0n },
    ]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 2, deferred: 0, posted: 0 });
    expect(await t.prisma.reconException.count({ where: { tenantId, type: 'unsupported_line' } })).toBe(2);
  });
});

describe('matcher under concurrency', () => {
  it('four runners on 300 lines: every line matched exactly once, ledger clears to zero', async () => {
    const { tenantId, http } = await tenantWithApi();
    const n = 300;
    await http.expected(Array.from({ length: n }, (_, i) => expected(`ORD-${i}`, `${100 + i}.00`)));
    await seedExternal(
      t.prisma,
      tenantId,
      Array.from({ length: n }, (_, i) => ({
        reference: `ORD-${i}`,
        gross: BigInt(100 + i) * 100n,
        fee: 500n,
      })),
    );

    const runs = await Promise.all([1, 2, 3, 4].map(() => t.matcher.runTenant(tenantId)));

    expect(runs.reduce((sum, r) => sum + r.matched, 0)).toBe(n);
    expect(runs.every((r) => r.exception === 0 && r.deferred === 0)).toBe(true);
    expect(await t.prisma.match.count({ where: { tenantId } })).toBe(n);
    expect(await t.prisma.expectedPayment.count({ where: { tenantId, status: 'reconciled' } })).toBe(n);
    expect(await t.prisma.ledgerTransaction.count({ where: { tenantId, kind: 'remittance_match' } })).toBe(n);
    expect(await balance(http, 'receivable:courier_a')).toBe('0.00');
    // sum(100..399) = 74850 gross; 300 x 5.00 fees = 1500.00
    expect(await balance(http, 'fees:courier_a')).toBe('1500.00');
    expect(await balance(http, 'bank')).toBe('73350.00');
  });

  it('two lines racing for one payment through pass 2: one matches, the other waits', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-1', '50.00')]);
    await seedExternal(t.prisma, tenantId, [
      { reference: null, gross: 5000n },
      { reference: null, gross: 5000n },
    ]);

    // Force the overlap instead of hoping for it: each runner pauses before posting until
    // the other arrives (or 500 ms pass). With the candidate row lock, the second runner is
    // blocked on that lock and never arrives, so the first goes ahead alone. Without the
    // lock, both arrive and both try to reconcile the same payment.
    const ledger = t.worker.get(LedgerService, { strict: false });
    const realPost = ledger.postMany.bind(ledger);
    let arrived = 0;
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(ledger, 'postMany').mockImplementation(async (...args) => {
      if (++arrived === 2) release();
      await Promise.race([bothArrived, new Promise((r) => setTimeout(r, 500))]);
      return realPost(...args);
    });
    let runs;
    try {
      runs = await Promise.all([t.matcher.runTenant(tenantId), t.matcher.runTenant(tenantId)]);
    } finally {
      spy.mockRestore();
    }

    expect(runs.reduce((s, r) => s + r.matched, 0)).toBe(1);
    expect(runs.reduce((s, r) => s + r.deferred, 0)).toBe(1);
    expect(await t.prisma.match.count({ where: { tenantId } })).toBe(1);
    expect(await balance(http, 'bank')).toBe('50.00');
  });
});

describe('exceptions API', () => {
  it('pages through exceptions created in the same instant without skipping or repeating', async () => {
    const { tenantId, http } = await tenantWithApi();
    const ids = await seedExternal(
      t.prisma,
      tenantId,
      Array.from({ length: 5 }, () => ({ reference: null, gross: 1n })),
    );
    await t.prisma.$executeRaw`
      INSERT INTO exceptions (tenant_id, type, external_transaction_id, details)
      SELECT ${tenantId}::uuid, 'unmatched_remittance', id, '{}'::jsonb FROM unnest(${ids}::uuid[]) AS id`;

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await http.exceptions(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((i: { id: string }) => i.id));
      cursor = res.body.next_cursor;
    } while (cursor);

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("does not show another tenant's exceptions and rejects a forged cursor", async () => {
    const a = await tenantWithApi();
    const b = await tenantWithApi();
    await seedExternal(t.prisma, a.tenantId, [{ reference: 'X', gross: 1n, ageHours: 100 }]);
    await t.matcher.runTenant(a.tenantId);

    expect((await a.http.exceptions()).body.items).toHaveLength(1);
    expect((await b.http.exceptions()).body.items).toHaveLength(0);
    expect((await b.http.balance('receivable:courier_a')).status).toBe(404);
    expect((await a.http.exceptions('?cursor=bm90LWEtY3Vyc29y')).status).toBe(400);
  });
});

describe('pass 3: one parcel for several orders', () => {
  it('matches when every order is open and the amounts add up exactly', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-A', '100.00'), expected('ORD-B', '50.00')]);
    const [line] = await seedExternal(t.prisma, tenantId, [
      { reference: 'ORD-A / ORD-B', gross: 15000n, fee: 1000n },
    ]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 1, exception: 0, deferred: 0, posted: 0 });

    const matches = await t.prisma.match.findMany({
      where: { tenantId, externalTransactionId: line },
      include: { expectedPayment: true },
      orderBy: { amountMinor: 'desc' },
    });
    expect(matches.map((m) => [m.pass, m.expectedPayment.orderRef, m.amountMinor])).toEqual([
      [3, 'ORD-A', 10000n],
      [3, 'ORD-B', 5000n],
    ]);
    expect(new Set(matches.map((m) => m.ledgerTransactionId)).size).toBe(1); // one posting for the line
    expect(await balance(http, 'receivable:courier_a')).toBe('0.00');
    expect(await balance(http, 'bank')).toBe('140.00');
  });

  it('tries the whole reference first, so a reference containing a separator is not split', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD/2026/7', '70.00')]);
    await seedExternal(t.prisma, tenantId, [{ reference: 'ORD/2026/7', gross: 7000n }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 1, exception: 0, deferred: 0, posted: 0 });
    expect((await t.prisma.match.findFirstOrThrow({ where: { tenantId } })).pass).toBe(1);
  });

  it('refuses when the amounts do not add up, or an order is already paid', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([
      expected('ORD-A', '100.00'),
      expected('ORD-B', '50.00'),
      expected('ORD-C', '30.00'),
    ]);
    await seedExternal(t.prisma, tenantId, [
      { reference: 'ORD-C', gross: 3000n }, // pays ORD-C first
      { reference: 'ORD-A, ORD-B', gross: 14000n }, // 10.00 short
      { reference: 'ORD-B + ORD-C', gross: 8000n }, // ORD-C is already paid
    ]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 1, exception: 2, deferred: 0, posted: 0 });
    const types = await t.prisma.reconException.findMany({ where: { tenantId }, select: { type: true } });
    expect(types.map((x) => x.type).sort()).toEqual(['already_reconciled', 'amount_mismatch']);
    expect(await t.prisma.expectedPayment.count({ where: { tenantId, status: 'open' } })).toBe(2);
  });

  it('waits while one of the orders is not loaded yet', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-A', '100.00')]);
    await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-A / ORD-LATER', gross: 15000n }]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 0, deferred: 1, posted: 0 });

    await http.expected([expected('ORD-LATER', '50.00')]);
    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 1, exception: 0, deferred: 0, posted: 0 });
  });

  it('two combined parcels racing for a shared order: one matches, the other is refused', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-A', '10.00'), expected('ORD-B', '20.00'), expected('ORD-C', '30.00')]);
    await seedExternal(t.prisma, tenantId, [
      { reference: 'ORD-A/ORD-B', gross: 3000n },
      { reference: 'ORD-B/ORD-C', gross: 5000n },
    ]);

    // Same forced overlap as the pass 2 race: without the row locks both would reach the writer.
    const writer = t.worker.get(MatchWriter, { strict: false });
    const realSettle = writer.settle.bind(writer);
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(writer, 'settle').mockImplementation(async (...args) => {
      if (++arrived === 2) release();
      await Promise.race([both, new Promise((r) => setTimeout(r, 500))]);
      return realSettle(...args);
    });
    let runs;
    try {
      runs = await Promise.all([t.matcher.runTenant(tenantId), t.matcher.runTenant(tenantId)]);
    } finally {
      spy.mockRestore();
    }

    expect(runs.reduce((n, r) => n + r.matched, 0)).toBe(1);
    expect(runs.reduce((n, r) => n + r.exception, 0)).toBe(1);
    expect((await t.prisma.reconException.findFirstOrThrow({ where: { tenantId } })).type).toBe(
      'already_reconciled',
    );
  });
});

describe('returned parcels', () => {
  it('posts the RTO charge when no open order is waiting for the parcel', async () => {
    const { tenantId, http } = await tenantWithApi();
    const [line] = await seedExternal(t.prisma, tenantId, [
      { reference: null, gross: 0n, fee: 18000n, counterparty: 'courier_b' },
    ]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 0, deferred: 0, posted: 1 });
    expect((await statusOf(line)).status).toBe('posted');
    expect(await balance(http, 'rto:courier_b')).toBe('180.00');
    expect(await balance(http, 'bank')).toBe('-180.00');
  });

  it('opens returned_order and posts nothing when the order is still expected', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-R', '90.00', '2026-11-05', 'courier_b')]);
    await seedExternal(t.prisma, tenantId, [
      { reference: 'ORD-R', gross: 0n, fee: 18000n, counterparty: 'courier_b' },
    ]);

    expect(await t.matcher.runTenant(tenantId)).toEqual({ matched: 0, exception: 1, deferred: 0, posted: 0 });
    expect(await t.prisma.reconException.findFirstOrThrow({ where: { tenantId } })).toMatchObject({
      type: 'returned_order',
      details: { rto_charge: '180.00' },
    });
    expect((await http.balance('rto:courier_b')).status).toBe(404);
  });
});

describe('outbox', () => {
  it('writes the event in the same transaction as the match, so a rollback leaves neither', async () => {
    const { tenantId, http } = await tenantWithApi();
    await http.expected([expected('ORD-1', '50.00')]);
    await seedExternal(t.prisma, tenantId, [{ reference: 'ORD-1', gross: 5000n }]);
    const writer = t.worker.get(MatchWriter, { strict: false });
    const realSettle = writer.settle.bind(writer);
    const spy = vi.spyOn(writer, 'settle').mockImplementation(async (...args) => {
      await realSettle(...args); // writes the match, the posting and the outbox event...
      throw new Error('crash before commit'); // ...then the transaction rolls back
    });

    await expect(t.matcher.runTenant(tenantId)).rejects.toThrow('crash before commit');
    spy.mockRestore();

    expect(await t.prisma.match.count({ where: { tenantId } })).toBe(0);
    expect(await t.prisma.outboxEvent.count({ where: { tenantId, type: 'remittance.matched' } })).toBe(0);

    expect((await t.matcher.runTenant(tenantId)).matched).toBe(1);
    expect(await t.prisma.outboxEvent.count({ where: { tenantId, type: 'remittance.matched' } })).toBe(1);
  });
});
