import request from 'supertest';
import { LedgerService } from '../../src/ledger/ledger.service.js';
import { api, createTenant, seedExternal, startApp, type ExternalSeed, type TestApp } from './harness.js';

let t: TestApp;

beforeAll(async () => {
  t = await startApp({ workers: false });
});

afterAll(async () => {
  await t?.close();
});

const ACTOR = 'ops@merchant.test';
const REASON = 'matched to the wrong order';

/** A tenant with the given orders and lines, after one matcher run. */
async function matched(orders: { ref: string; amount: string }[], lines: ExternalSeed[]) {
  const tenant = await createTenant(t.prisma);
  const http = api(t.app, tenant.auth);
  const res = await http.expected(
    orders.map((o) => ({
      order_ref: o.ref,
      counterparty: 'courier_a',
      amount: o.amount,
      currency: 'PKR',
      expected_date: '2026-11-05',
    })),
  );
  expect(res.status).toBe(200);
  const lineIds = await seedExternal(t.prisma, tenant.tenantId, lines);
  await t.matcher.runTenant(tenant.tenantId);
  const server = () => request(t.app.getHttpServer());
  return {
    ...tenant,
    lineIds,
    unmatch: (lineId: string, body: object = { actor: ACTOR, reason: REASON }) =>
      server().post(`/v1/remittance-lines/${lineId}/unmatch`).set('Authorization', tenant.auth).send(body),
    resolve: (exceptionId: string, body: object) =>
      server().post(`/v1/exceptions/${exceptionId}/resolve`).set('Authorization', tenant.auth).send(body),
    balance: async (code: string) => (await http.balance(code)).body.balance as string,
    payment: (ref: string) =>
      t.prisma.expectedPayment.findFirstOrThrow({ where: { tenantId: tenant.tenantId, orderRef: ref } }),
  };
}

describe('unmatching a remittance line', () => {
  it('posts a mirror-image reversal, reopens the payment and hands the line back as an exception', async () => {
    const s = await matched(
      [{ ref: 'ORD-1', amount: '100.00' }],
      [{ reference: 'ORD-1', gross: 10000n, fee: 500n }],
    );
    const [lineId] = s.lineIds;
    expect(await s.balance('bank')).toBe('95.00');
    const original = await t.prisma.match.findFirstOrThrow({ where: { externalTransactionId: lineId } });

    const res = await s.unmatch(lineId);
    expect(res.status).toBe(200);
    expect(res.body.line_id).toBe(lineId);

    // Back to where it was before the match; the original posting is untouched.
    expect(await s.balance('bank')).toBe('0.00');
    expect(await s.balance('fees:courier_a')).toBe('0.00');
    expect(await s.balance('receivable:courier_a')).toBe('100.00');
    const reversal = await t.prisma.ledgerTransaction.findFirstOrThrow({
      where: { reversesId: original.ledgerTransactionId },
      include: { entries: true },
    });
    expect(reversal.kind).toBe('match_reversal');
    const originalEntries = await t.prisma.ledgerEntry.findMany({
      where: { transactionId: original.ledgerTransactionId },
    });
    expect(originalEntries).toHaveLength(3);
    const flip = (side: string) => (side === 'debit' ? 'credit' : 'debit');
    const asKeys = (entries: { accountId: string; side: string; amountMinor: bigint }[]) =>
      entries.map((e) => `${e.accountId}|${e.side}|${e.amountMinor}`).sort((a, b) => a.localeCompare(b));
    expect(asKeys(reversal.entries)).toEqual(
      asKeys(originalEntries.map((e) => ({ ...e, side: flip(e.side) }))),
    );

    const match = await t.prisma.match.findUniqueOrThrow({ where: { id: original.id } });
    expect(match.reversedAt).not.toBeNull();
    expect(match.reversalLedgerTransactionId).toBe(reversal.id);
    expect((await s.payment('ORD-1')).status).toBe('open');
    expect((await t.prisma.externalTransaction.findUniqueOrThrow({ where: { id: lineId } })).status).toBe(
      'exception',
    );

    const exception = await t.prisma.reconException.findUniqueOrThrow({
      where: { id: res.body.exception_id },
      include: { events: true },
    });
    expect(exception).toMatchObject({
      type: 'match_reversed',
      status: 'open',
      externalTransactionId: lineId,
    });
    const key = await t.prisma.apiKey.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    expect(exception.events).toMatchObject([{ action: 'opened', actor: ACTOR, apiKeyId: key.id }]);
    expect(exception.details).toMatchObject({ reason: REASON, reversal_ledger_transaction_id: reversal.id });

    const events = await t.prisma.outboxEvent.findMany({
      where: { tenantId: s.tenantId, type: 'remittance.unmatched' },
    });
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ line_id: lineId, actor: ACTOR, reason: REASON });
  });

  it('lets the line be matched again with a fresh posting, and reversed again', async () => {
    const s = await matched(
      [{ ref: 'ORD-1', amount: '100.00' }],
      [{ reference: 'ORD-1', gross: 10000n, fee: 500n }],
    );
    const [lineId] = s.lineIds;
    const paymentId = (await s.payment('ORD-1')).id;

    const first = await s.unmatch(lineId);
    const rematch = await s.resolve(first.body.exception_id, {
      resolution: 'manual_match',
      expected_payment_id: paymentId,
      actor: ACTOR,
    });
    expect(rematch.status).toBe(200);
    expect(await s.balance('bank')).toBe('95.00');
    expect(await s.balance('receivable:courier_a')).toBe('0.00');
    expect((await s.payment('ORD-1')).status).toBe('reconciled');

    const postings = await t.prisma.ledgerTransaction.findMany({
      where: { tenantId: s.tenantId, idempotencyKey: { startsWith: `match:${lineId}` } },
      orderBy: { createdAt: 'asc' },
    });
    expect(postings.map((p) => p.idempotencyKey)).toEqual([`match:${lineId}`, `match:${lineId}:2`]);
    const active = await t.prisma.match.findMany({
      where: { externalTransactionId: lineId, reversedAt: null },
    });
    expect(active.map((m) => m.ledgerTransactionId)).toEqual([postings[1].id]);

    expect((await s.unmatch(lineId)).status).toBe(200);
    expect(await s.balance('bank')).toBe('0.00');
    expect(
      await t.prisma.ledgerTransaction.count({ where: { tenantId: s.tenantId, kind: 'match_reversal' } }),
    ).toBe(2);
  });

  it('reopens every order of a combined parcel with one reversal', async () => {
    const s = await matched(
      [
        { ref: 'ORD-A', amount: '30.00' },
        { ref: 'ORD-B', amount: '20.00' },
      ],
      [{ reference: 'ORD-A / ORD-B', gross: 5000n }],
    );
    expect((await s.payment('ORD-A')).status).toBe('reconciled');

    const res = await s.unmatch(s.lineIds[0]);
    expect(res.status).toBe(200);
    expect((await s.payment('ORD-A')).status).toBe('open');
    expect((await s.payment('ORD-B')).status).toBe('open');
    expect(
      await t.prisma.ledgerTransaction.count({ where: { tenantId: s.tenantId, kind: 'match_reversal' } }),
    ).toBe(1);
    expect(await s.balance('receivable:courier_a')).toBe('50.00');
  });

  it('answers a repeated request with the same exception and reverses only once', async () => {
    const s = await matched([{ ref: 'ORD-1', amount: '100.00' }], [{ reference: 'ORD-1', gross: 10000n }]);
    const first = await s.unmatch(s.lineIds[0]);
    const again = await s.unmatch(s.lineIds[0]);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(
      await t.prisma.ledgerTransaction.count({ where: { tenantId: s.tenantId, kind: 'match_reversal' } }),
    ).toBe(1);
  });

  it('reverses once when two requests race', async () => {
    const s = await matched([{ ref: 'ORD-1', amount: '100.00' }], [{ reference: 'ORD-1', gross: 10000n }]);

    // Force the overlap: each request pauses before reversing until the other arrives or 500 ms
    // pass. With the line lock the second waits on it and never arrives, so the first goes alone.
    const ledger = t.app.get(LedgerService, { strict: false });
    const realReverse = ledger.reverse.bind(ledger);
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(ledger, 'reverse').mockImplementation(async (...args) => {
      if (++arrived === 2) release();
      await Promise.race([both, new Promise((r) => setTimeout(r, 500))]);
      return realReverse(...args);
    });
    let responses;
    try {
      responses = await Promise.all([s.unmatch(s.lineIds[0]), s.unmatch(s.lineIds[0])]);
    } finally {
      spy.mockRestore();
    }

    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(responses[0].body).toEqual(responses[1].body);
    expect(
      await t.prisma.ledgerTransaction.count({ where: { tenantId: s.tenantId, kind: 'match_reversal' } }),
    ).toBe(1);
    expect(await s.balance('bank')).toBe('0.00');
  });

  it('refuses lines that are not matched, other tenants and requests without a reason', async () => {
    const s = await matched(
      [{ ref: 'ORD-1', amount: '100.00' }],
      [
        { reference: 'ORD-1', gross: 10000n },
        { reference: 'ORD-NONE', gross: 700n },
      ],
    );
    const [matchedLine, unmatchedLine] = s.lineIds;
    expect((await s.unmatch(unmatchedLine)).status).toBe(409);
    expect((await s.unmatch(matchedLine, { actor: ACTOR })).status).toBe(400);
    expect((await s.unmatch(matchedLine, { actor: ACTOR, reason: '  ' })).status).toBe(400);
    expect((await s.unmatch('not-a-uuid')).status).toBe(404);

    const other = await createTenant(t.prisma, 'Other');
    const cross = await request(t.app.getHttpServer())
      .post(`/v1/remittance-lines/${matchedLine}/unmatch`)
      .set('Authorization', other.auth)
      .send({ actor: ACTOR, reason: REASON });
    expect(cross.status).toBe(404);
    expect((await s.payment('ORD-1')).status).toBe('reconciled');
  });
});

describe('ledger reversal invariants', () => {
  it('allows one reversal per transaction and never a reversal of a reversal', async () => {
    const s = await matched([{ ref: 'ORD-1', amount: '100.00' }], [{ reference: 'ORD-1', gross: 10000n }]);
    const { ledgerTransactionId } = await t.prisma.match.findFirstOrThrow({
      where: { tenantId: s.tenantId },
    });
    await s.unmatch(s.lineIds[0]);
    const reversal = await t.prisma.ledgerTransaction.findFirstOrThrow({
      where: { reversesId: ledgerTransactionId },
    });

    // A second reversal under another key is stopped by the database, not only by the service.
    await expect(
      t.prisma.$executeRaw`
        INSERT INTO ledger_transactions (tenant_id, idempotency_key, kind, occurred_at, reverses_id)
        VALUES (${s.tenantId}::uuid, 'other-key', 'match_reversal', now(), ${ledgerTransactionId}::uuid)`,
    ).rejects.toThrow(/ledger_transactions_reversed_once/);

    const ledger = t.worker.get(LedgerService, { strict: false });
    await expect(
      t.prisma.$transaction((tx) => ledger.reverse(tx, s.tenantId, reversal.id, 'match_reversal')),
    ).rejects.toThrow(/is itself a reversal/);
  });
});
