import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/core/prisma.service.js';
import { newSecret } from '../../src/webhooks/delivery.js';
import { endpointSecretContext, SecretBox } from '../../src/webhooks/secret-box.js';
import { createTenant, seedExternal, startApp, WEBHOOK_SECRET_KEY, type TestApp } from './harness.js';

const box = new SecretBox(WEBHOOK_SECRET_KEY);

// Row-level security is the second line of tenant isolation. These tests query the way a
// buggy API path would, with no tenant filter, and check that Postgres still keeps tenants apart.

let t: TestApp;
let apiDb: PrismaService;

beforeAll(async () => {
  t = await startApp({ workers: false });
  apiDb = t.app.get(PrismaService);
});

afterAll(async () => {
  await t?.close();
});

async function tenantWithData(name: string) {
  const { tenantId } = await createTenant(t.prisma, name);
  const [lineId] = await seedExternal(t.prisma, tenantId, [{ reference: `${name}-1`, gross: 5000n }]);
  const payment = await t.prisma.expectedPayment.create({
    data: {
      tenantId,
      orderRef: `${name}-1`,
      counterparty: 'courier_a',
      amountMinor: 5000n,
      currency: 'PKR',
      expectedDate: new Date('2026-11-12'),
    },
  });
  const exception = await t.prisma.reconException.create({
    data: { tenantId, type: 'unmatched_remittance', externalTransactionId: lineId, details: {} },
  });
  const endpointId = randomUUID();
  await t.prisma.webhookEndpoint.create({
    data: {
      id: endpointId,
      tenantId,
      url: 'https://example.com/hook',
      secretEncrypted: box.seal(newSecret(), endpointSecretContext(tenantId, endpointId)),
      eventTypes: [],
    },
  });
  return { tenantId, lineId, paymentId: payment.id, exceptionId: exception.id };
}

describe('row-level security', () => {
  it('is enabled, with a policy, on every table that holds tenant data', async () => {
    const tables = await t.prisma.$queryRaw<{ name: string; rls: boolean; policies: number }[]>`
      SELECT c.relname AS name, c.relrowsecurity AS rls,
             (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND (c.relname = 'tenants' OR EXISTS (
          SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped))`;

    expect(tables.map((x) => x.name)).toEqual(
      expect.arrayContaining(['tenants', 'api_keys', 'ledger_entries']),
    );
    expect(tables.filter((x) => !x.rls || x.policies === 0).map((x) => x.name)).toEqual([]);
  });

  it('shows the API only the current tenant, even for a query with no tenant filter', async () => {
    const a = await tenantWithData('A');
    await tenantWithData('B');

    const seen = await apiDb.forTenant(a.tenantId, async (tx) => {
      const tenantsOf = (rows: { tenantId: string }[]) => [...new Set(rows.map((r) => r.tenantId))];
      const select = { tenantId: true } as const;
      return {
        ingestionFiles: tenantsOf(await tx.ingestionFile.findMany({ select })),
        lines: tenantsOf(await tx.externalTransaction.findMany({ select })),
        payments: tenantsOf(await tx.expectedPayment.findMany({ select })),
        exceptions: tenantsOf(await tx.reconException.findMany({ select })),
        endpoints: tenantsOf(await tx.webhookEndpoint.findMany({ select })),
      };
    });

    expect(seen).toEqual({
      ingestionFiles: [a.tenantId],
      lines: [a.tenantId],
      payments: [a.tenantId],
      exceptions: [a.tenantId],
      endpoints: [a.tenantId],
    });
  });

  it("does not let the API change or create another tenant's rows", async () => {
    const a = await tenantWithData('C');
    const b = await tenantWithData('D');

    const updated = await apiDb.forTenant(a.tenantId, (tx) =>
      tx.expectedPayment.updateMany({ where: { id: b.paymentId }, data: { status: 'written_off' } }),
    );
    expect(updated.count).toBe(0);
    expect((await t.prisma.expectedPayment.findUniqueOrThrow({ where: { id: b.paymentId } })).status).toBe(
      'open',
    );

    await expect(
      apiDb.forTenant(a.tenantId, (tx) =>
        tx.webhookEndpoint.create({
          data: {
            tenantId: b.tenantId,
            url: 'https://example.com/x',
            secretEncrypted: box.seal(newSecret(), 'x'),
            eventTypes: [],
          },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('shows the API nothing outside a tenant transaction, including on a reused connection', async () => {
    await tenantWithData('E');
    expect(await t.prisma.externalTransaction.count()).toBeGreaterThan(0);

    expect(await apiDb.externalTransaction.count()).toBe(0);
    // After a transaction-local setting ends, Postgres reports '' rather than no value.
    const afterReset = await apiDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', '', true)`;
      return tx.externalTransaction.count();
    });
    expect(afterReset).toBe(0);
  });

  it('gives the API no access to api keys or tenants, and no deletes', async () => {
    const a = await tenantWithData('F');

    await expect(apiDb.forTenant(a.tenantId, (tx) => tx.apiKey.findMany())).rejects.toThrow(
      /permission denied/,
    );
    await expect(apiDb.forTenant(a.tenantId, (tx) => tx.tenant.findMany())).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      apiDb.forTenant(a.tenantId, (tx) => tx.webhookEndpoint.deleteMany({ where: { tenantId: a.tenantId } })),
    ).rejects.toThrow(/permission denied/);
  });

  it('refuses a database role that would bypass row-level security', async () => {
    await expect(apiDb.assertRowLevelSecurityApplies()).resolves.toBeUndefined();
    await expect(t.prisma.assertRowLevelSecurityApplies()).rejects.toThrow(/bypasses row-level security/);
  });
});
