import request from 'supertest';
import { api, createTenant, seedExternal, startApp, type ExternalSeed, type TestApp } from './harness.js';

let t: TestApp;

beforeAll(async () => {
  t = await startApp({ workers: false });
});

afterAll(async () => {
  await t?.close();
});

const order = (ref: string, amount: string, counterparty = 'courier_a') => ({
  order_ref: ref,
  counterparty,
  amount,
  currency: 'PKR',
  expected_date: '2026-11-05',
});

/** Orders, then lines aged past the grace period, then one matcher run. Returns each line's exception. */
async function scenario(orders: object[], lines: ExternalSeed[]) {
  const tenant = await createTenant(t.prisma);
  expect((await api(t.app, tenant.auth).expected(orders)).status).toBe(200);
  const lineIds = await seedExternal(
    t.prisma,
    tenant.tenantId,
    lines.map((l) => ({ ageHours: 73, valueDate: '2026-11-06', ...l })),
  );
  await t.matcher.runTenant(tenant.tenantId);
  const exceptionOf = async (lineId: string) =>
    (await t.prisma.reconException.findFirstOrThrow({ where: { externalTransactionId: lineId } })).id;
  const candidates = (exceptionId: string, auth = tenant.auth) =>
    request(t.app.getHttpServer()).get(`/v1/exceptions/${exceptionId}/candidates`).set('Authorization', auth);
  return { ...tenant, lineIds, exceptionOf, candidates };
}

const refs = (body: { candidates: { order_ref: string }[] }) => body.candidates.map((c) => c.order_ref);

describe('exception desk: candidate retrieval', () => {
  it('finds the order behind a typo in the reference, ranked first', async () => {
    const s = await scenario(
      [order('ORD-123456', '100.00'), order('ORD-123457', '100.00'), order('ORD-654321', '80.00')],
      [{ reference: 'ORD-12356', gross: 10000n }],
    );
    const res = await s.candidates(await s.exceptionOf(s.lineIds[0]));
    expect(res.status).toBe(200);
    expect(res.body.exception.type).toBe('unmatched_remittance');
    expect(refs(res.body)[0]).toBe('ORD-123456');
    expect(res.body.candidates[0]).toMatchObject({
      status: 'open',
      amount_difference: '0.00',
      days_apart: 1,
    });
    expect(res.body.candidates[0].reference_similarity).toBeGreaterThan(0.5);
    expect(refs(res.body)).not.toContain('ORD-654321');
  });

  it('ranks the exact amount above a neighbouring ref that shares more trigrams with a dropped digit', async () => {
    // ORD-10024 is ORD-100234 with a digit dropped, but shares more trigrams with ORD-100245.
    const s = await scenario(
      [order('ORD-100234', '100.00'), order('ORD-100245', '80.00'), order('ORD-100241', '81.00')],
      [{ reference: 'ORD-10024', gross: 10000n }],
    );
    const res = await s.candidates(await s.exceptionOf(s.lineIds[0]));
    const [first, ...rest] = res.body.candidates;
    expect(first.order_ref).toBe('ORD-100234');
    expect(
      rest.some((c: { reference_similarity: number }) => c.reference_similarity > first.reference_similarity),
    ).toBe(true);
  });

  it('shows the shortfall for a short payment', async () => {
    const s = await scenario([order('ORD-1', '100.00')], [{ reference: 'ORD-1', gross: 9000n, ageHours: 0 }]);
    const res = await s.candidates(await s.exceptionOf(s.lineIds[0]));
    expect(res.body.exception.type).toBe('amount_mismatch');
    expect(res.body.candidates[0]).toMatchObject({
      order_ref: 'ORD-1',
      reference_similarity: 1,
      amount_difference: '10.00',
    });
  });

  it('shows which line already settled the order of a duplicate remittance', async () => {
    const s = await scenario(
      [order('ORD-1', '100.00')],
      [
        { reference: 'ORD-1', gross: 10000n, ageHours: 0 },
        { reference: 'ORD-1', gross: 10000n, ageHours: 0 },
      ],
    );
    const settled = await t.prisma.match.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    const duplicate = s.lineIds.find((id) => id !== settled.externalTransactionId)!;
    const res = await s.candidates(await s.exceptionOf(duplicate));
    expect(res.body.exception.type).toBe('already_reconciled');
    expect(res.body.candidates[0]).toMatchObject({
      order_ref: 'ORD-1',
      status: 'reconciled',
      settled_by_line_id: settled.externalTransactionId,
    });
  });

  it('offers every same-amount order for a line without a reference, and nothing else', async () => {
    const s = await scenario(
      [
        order('ORD-A', '75.00'),
        order('ORD-B', '75.00'),
        order('ORD-C', '76.00'),
        order('ORD-D', '75.00', 'courier_b'),
      ],
      [{ reference: null, gross: 7500n, ageHours: 0 }],
    );
    const res = await s.candidates(await s.exceptionOf(s.lineIds[0]));
    expect(res.body.exception.type).toBe('ambiguous_match');
    expect(refs(res.body).sort()).toEqual(['ORD-A', 'ORD-B']);
    expect(
      res.body.candidates.every((c: { reference_similarity: number }) => c.reference_similarity === 0),
    ).toBe(true);
  });

  it('returns at most 5 candidates and 404 for another tenant', async () => {
    const s = await scenario(
      Array.from({ length: 8 }, (_, i) => order(`ORD-90000${i}`, '50.00')),
      [{ reference: null, gross: 5000n, ageHours: 0 }],
    );
    const exceptionId = await s.exceptionOf(s.lineIds[0]);
    expect((await s.candidates(exceptionId)).body.candidates).toHaveLength(5);

    const other = await createTenant(t.prisma, 'Other');
    expect((await s.candidates(exceptionId, other.auth)).status).toBe(404);
    expect((await s.candidates('not-a-uuid')).status).toBe(404);
  });
});
