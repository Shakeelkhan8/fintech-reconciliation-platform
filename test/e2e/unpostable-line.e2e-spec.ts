import { api, createTenant, seedExternal, startApp, type TestApp } from './harness.js';

let t: TestApp;
beforeAll(async () => {
  t = await startApp({ workers: false });
});
afterAll(async () => {
  await t?.close();
});

const order = (ref: string, amount: string) => ({
  order_ref: ref,
  counterparty: 'courier_a',
  amount,
  currency: 'PKR',
  expected_date: '2026-11-05',
});

describe('a line that cannot be posted', () => {
  it('becomes an exception for a person, and the lines after it still match', async () => {
    const tenant = await createTenant(t.prisma);
    expect(
      (await api(t.app, tenant.auth).expected([order('ORD-BAD', '1.00'), order('ORD-OK', '100.00')])).status,
    ).toBe(200);
    // Fees above the amount: a negative net. The parsers refuse it now; the matcher must still
    // turn it into an exception before posting, and go on. It is claimed first (older).
    const [bad] = await seedExternal(t.prisma, tenant.tenantId, [
      { reference: 'ORD-BAD', gross: 100n, fee: 200n, ageHours: 1 },
    ]);
    const [good] = await seedExternal(t.prisma, tenant.tenantId, [
      { reference: 'ORD-OK', gross: 10000n, fee: 500n },
    ]);

    await t.matcher.runTenant(tenant.tenantId);

    const line = (id: string) => t.prisma.externalTransaction.findUniqueOrThrow({ where: { id } });
    expect((await line(good)).status).toBe('matched');
    expect((await line(bad)).status).toBe('exception');
    const exception = await t.prisma.reconException.findFirstOrThrow({
      where: { externalTransactionId: bad },
    });
    expect(exception).toMatchObject({ type: 'unsupported_line', status: 'open' });
    expect(exception.details).toMatchObject({
      reason: expect.stringMatching(/fees above the collected amount/),
    });
    // Nothing of the failed attempt is left behind.
    expect(await t.prisma.match.count({ where: { externalTransactionId: bad } })).toBe(0);
  });
});
