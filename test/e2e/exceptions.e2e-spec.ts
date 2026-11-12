import request from 'supertest';
import { MatchWriter } from '../../src/matching/match-writer.js';
import { api, createTenant, seedExternal, startApp, type ExternalSeed, type TestApp } from './harness.js';

/** No queue workers: the tests run the matcher themselves to create exceptions. */
let t: TestApp;
beforeAll(async () => {
  t = await startApp({ workers: false });
});
afterAll(async () => {
  await t?.close();
});

const ACTOR = 'ops@example.com';

async function setup(payments: { ref: string; amount: string }[], lines: ExternalSeed[]) {
  const tenant = await createTenant(t.prisma);
  const http = api(t.app, tenant.auth);
  if (payments.length > 0) {
    const res = await http.expected(
      payments.map((p) => ({
        order_ref: p.ref,
        counterparty: 'courier_a',
        amount: p.amount,
        currency: 'PKR',
        expected_date: '2026-11-05',
      })),
    );
    expect(res.status).toBe(200);
  }
  await seedExternal(t.prisma, tenant.tenantId, lines);
  await t.matcher.runTenant(tenant.tenantId);

  const server = () => request(t.app.getHttpServer());
  const ex = {
    list: async () => (await http.exceptions()).body.items as { id: string; type: string }[],
    get: (id: string) => server().get(`/v1/exceptions/${id}`).set('Authorization', tenant.auth),
    assign: (id: string, body: object) =>
      server().post(`/v1/exceptions/${id}/assign`).set('Authorization', tenant.auth).send(body),
    resolve: (id: string, body: object) =>
      server().post(`/v1/exceptions/${id}/resolve`).set('Authorization', tenant.auth).send(body),
  };
  const paymentId = async (ref: string) =>
    (await t.prisma.expectedPayment.findFirstOrThrow({ where: { tenantId: tenant.tenantId, orderRef: ref } }))
      .id;
  const balance = async (code: string) => {
    const res = await http.balance(code);
    return res.status === 200 ? res.body.balance : `HTTP ${res.status}`;
  };
  return { ...tenant, http, ex, paymentId, balance };
}

describe('audit trail', () => {
  it('the matcher records an opened event, attributed to the system', async () => {
    const s = await setup([], [{ reference: 'ORD-GONE', gross: 5000n, ageHours: 73 }]);
    const [exc] = await s.ex.list();

    const detail = (await s.ex.get(exc.id)).body;

    expect(detail).toMatchObject({ type: 'unmatched_remittance', status: 'open' });
    expect(detail.externalTransaction).toMatchObject({
      reference: 'ORD-GONE',
      gross: '50.00',
      status: 'exception',
    });
    expect(detail.events).toEqual([
      expect.objectContaining({
        action: 'opened',
        actor: 'system:matcher',
        fromStatus: null,
        toStatus: 'open',
      }),
    ]);
  });

  it('events are append-only at the database', async () => {
    const s = await setup([], [{ reference: 'ORD-GONE', gross: 5000n, ageHours: 73 }]);
    expect(await s.ex.list()).toHaveLength(1);

    await expect(t.prisma.$executeRaw`UPDATE exception_events SET actor = 'someone else'`).rejects.toThrow(
      /append-only/,
    );
    await expect(t.prisma.$executeRaw`DELETE FROM exception_events`).rejects.toThrow(/append-only/);
  });
});

describe('assign', () => {
  it('assigns, records who did it with which key, and ignores a repeat', async () => {
    const s = await setup([], [{ reference: 'ORD-GONE', gross: 5000n, ageHours: 73 }]);
    const [exc] = await s.ex.list();

    const res = await s.ex.assign(exc.id, { assignee: 'ali', actor: ACTOR });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'assigned', assignee: 'ali' });

    const again = await s.ex.assign(exc.id, { assignee: 'ali', actor: ACTOR });
    expect(again.body.events).toHaveLength(2); // opened + one assigned

    const event = await t.prisma.exceptionEvent.findFirstOrThrow({
      where: { exceptionId: exc.id, action: 'assigned' },
    });
    const key = await t.prisma.apiKey.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    expect(event).toMatchObject({ actor: ACTOR, apiKeyId: key.id, fromStatus: 'open', toStatus: 'assigned' });
  });

  it('rejects a missing actor (400) and an unknown id (404)', async () => {
    const s = await setup([], [{ reference: 'ORD-GONE', gross: 5000n, ageHours: 73 }]);
    const [exc] = await s.ex.list();

    expect((await s.ex.assign(exc.id, { assignee: 'ali' })).status).toBe(400);
    expect((await s.ex.assign(crypto.randomUUID(), { assignee: 'ali', actor: ACTOR })).status).toBe(404);
  });
});

describe('resolve: manual_match', () => {
  it('applies the line to the chosen payment exactly like an automatic match, and a replay is a no-op', async () => {
    // The courier mistyped the reference, so the matcher gave up after the grace period.
    const s = await setup(
      [{ ref: 'ORD-1', amount: '50.00' }],
      [{ reference: 'ORD-TYPO', gross: 5000n, fee: 300n, ageHours: 73 }],
    );
    const [exc] = await s.ex.list();
    const body = {
      resolution: 'manual_match',
      expected_payment_id: await s.paymentId('ORD-1'),
      actor: ACTOR,
    };

    const res = await s.ex.resolve(exc.id, body);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'resolved',
      resolution: 'manual_match',
      expectedPaymentId: body.expected_payment_id,
    });
    expect(res.body.externalTransaction.status).toBe('matched');
    expect(await t.prisma.match.findFirstOrThrow({ where: { tenantId: s.tenantId } })).toMatchObject({
      pass: 0,
    });
    expect(await s.balance('receivable:courier_a')).toBe('0.00');
    expect(await s.balance('bank')).toBe('47.00');

    const replay = await s.ex.resolve(exc.id, body);
    expect(replay.status).toBe(200);
    expect(replay.body.events.map((e: { action: string }) => e.action)).toEqual(['opened', 'resolved']);
    expect(
      await t.prisma.ledgerTransaction.count({ where: { tenantId: s.tenantId, kind: 'manual_match' } }),
    ).toBe(1);

    expect((await s.ex.resolve(exc.id, { resolution: 'dismiss', note: 'x', actor: ACTOR })).status).toBe(409);
  });

  it('refuses a different amount (422), a closed payment (409) and another tenant’s payment (422)', async () => {
    const s = await setup(
      [
        { ref: 'ORD-OTHER-AMOUNT', amount: '60.00' },
        { ref: 'ORD-PAID', amount: '50.00' },
      ],
      [
        { reference: 'ORD-PAID', gross: 5000n }, // matched automatically, closing ORD-PAID
        { reference: 'ORD-TYPO', gross: 5000n, ageHours: 73 },
      ],
    );
    const [exc] = await s.ex.list();
    const other = await setup([{ ref: 'ORD-X', amount: '50.00' }], []);
    const resolve = (paymentId: string) =>
      s.ex.resolve(exc.id, { resolution: 'manual_match', expected_payment_id: paymentId, actor: ACTOR });

    expect((await resolve(await s.paymentId('ORD-OTHER-AMOUNT'))).status).toBe(422);
    expect((await resolve(await s.paymentId('ORD-PAID'))).status).toBe(409);
    expect((await resolve(await other.paymentId('ORD-X'))).status).toBe(422);
    expect((await s.ex.get(exc.id)).body.status).toBe('open'); // nothing changed
  });
});

describe('resolve: accept_short', () => {
  it('matches the line and writes off the shortfall; the receivable clears', async () => {
    const s = await setup(
      [{ ref: 'ORD-1', amount: '100.00' }],
      [{ reference: 'ORD-1', gross: 9000n, fee: 500n }],
    );
    const [exc] = await s.ex.list();
    expect(exc.type).toBe('amount_mismatch');

    const res = await s.ex.resolve(exc.id, {
      resolution: 'accept_short',
      note: 'courier deducted damage',
      actor: ACTOR,
    });

    expect(res.status).toBe(200);
    expect(res.body.events.at(-1).details).toMatchObject({
      shortfall: '10.00',
      note: 'courier deducted damage',
    });
    expect(await s.balance('receivable:courier_a')).toBe('0.00');
    expect(await s.balance('bank')).toBe('85.00');
    expect(await s.balance('fees:courier_a')).toBe('5.00');
    expect(await s.balance('writeoff:short_remittance')).toBe('10.00');
  });

  it('refuses an overpayment (422) and leaves everything as it was', async () => {
    const s = await setup([{ ref: 'ORD-1', amount: '100.00' }], [{ reference: 'ORD-1', gross: 11000n }]);
    const [exc] = await s.ex.list();

    expect((await s.ex.resolve(exc.id, { resolution: 'accept_short', actor: ACTOR })).status).toBe(422);
    expect((await s.ex.get(exc.id)).body.status).toBe('open');
    expect(await s.balance('receivable:courier_a')).toBe('100.00');
  });

  it('is only allowed for amount_mismatch', async () => {
    const s = await setup([], [{ reference: 'ORD-GONE', gross: 5000n, ageHours: 73 }]);
    const [exc] = await s.ex.list();

    expect((await s.ex.resolve(exc.id, { resolution: 'accept_short', actor: ACTOR })).status).toBe(422);
  });
});

describe('resolve: dismiss', () => {
  it('requires a reason, moves no money and marks the line dismissed', async () => {
    const s = await setup([], [{ reference: 'ORD-1', gross: 5000n, currency: 'USD' }]);
    const [exc] = await s.ex.list();

    expect((await s.ex.resolve(exc.id, { resolution: 'dismiss', actor: ACTOR })).status).toBe(400);
    const res = await s.ex.resolve(exc.id, {
      resolution: 'dismiss',
      note: 'USD line, handled manually',
      actor: ACTOR,
    });

    expect(res.body).toMatchObject({ status: 'resolved', resolution: 'dismiss' });
    expect(res.body.externalTransaction.status).toBe('dismissed');
    expect(await t.prisma.ledgerTransaction.count({ where: { tenantId: s.tenantId } })).toBe(0);
  });
});

describe('resolve under concurrency', () => {
  it('two exceptions racing to manual-match one payment: one wins, the other gets 409', async () => {
    const s = await setup(
      [{ ref: 'ORD-1', amount: '50.00' }],
      [
        { reference: 'TYPO-A', gross: 5000n, ageHours: 73 },
        { reference: 'TYPO-B', gross: 5000n, ageHours: 73 },
      ],
    );
    const [a, b] = await s.ex.list();
    const paymentId = await s.paymentId('ORD-1');

    // Force the overlap (see the matcher race test): each resolver pauses before writing
    // until the other arrives or 500 ms pass. With the payment row lock the second one
    // cannot arrive, so the first goes ahead alone.
    const writer = t.app.get(MatchWriter, { strict: false });
    const realApply = writer.apply.bind(writer);
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(writer, 'apply').mockImplementation(async (...args) => {
      if (++arrived === 2) release();
      await Promise.race([both, new Promise((r) => setTimeout(r, 500))]);
      return realApply(...args);
    });
    let statuses: number[];
    try {
      const body = { resolution: 'manual_match', expected_payment_id: paymentId, actor: ACTOR };
      statuses = (await Promise.all([s.ex.resolve(a.id, body), s.ex.resolve(b.id, body)])).map(
        (r) => r.status,
      );
    } finally {
      spy.mockRestore();
    }

    expect(statuses.sort((x, y) => x - y)).toEqual([200, 409]);
    expect(await t.prisma.match.count({ where: { tenantId: s.tenantId } })).toBe(1);
    expect(await s.balance('bank')).toBe('50.00');
  });

  it('the same resolution sent twice at once: both 200, one decision recorded', async () => {
    const s = await setup(
      [{ ref: 'ORD-1', amount: '50.00' }],
      [{ reference: 'TYPO', gross: 5000n, ageHours: 73 }],
    );
    const [exc] = await s.ex.list();
    const body = {
      resolution: 'manual_match',
      expected_payment_id: await s.paymentId('ORD-1'),
      actor: ACTOR,
    };

    const results = await Promise.all([s.ex.resolve(exc.id, body), s.ex.resolve(exc.id, body)]);

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await t.prisma.exceptionEvent.count({ where: { exceptionId: exc.id, action: 'resolved' } })).toBe(
      1,
    );
    expect(await t.prisma.match.count({ where: { tenantId: s.tenantId } })).toBe(1);
  });
});

describe('tenant isolation', () => {
  it('another tenant cannot read, assign or resolve an exception (404)', async () => {
    const a = await setup([], [{ reference: 'ORD-GONE', gross: 5000n, ageHours: 73 }]);
    const b = await setup([], []);
    const [exc] = await a.ex.list();

    expect((await b.ex.get(exc.id)).status).toBe(404);
    expect((await b.ex.assign(exc.id, { assignee: 'x', actor: ACTOR })).status).toBe(404);
    expect((await b.ex.resolve(exc.id, { resolution: 'dismiss', note: 'x', actor: ACTOR })).status).toBe(404);
    expect((await a.ex.get(exc.id)).body.status).toBe('open');
  });
});
