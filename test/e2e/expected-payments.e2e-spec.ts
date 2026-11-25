import request from 'supertest';
import { api, createTenant, startApp, type TestApp } from './harness.js';

let t: TestApp;

beforeAll(async () => {
  t = await startApp({ workers: false });
});

afterAll(async () => {
  await t?.close();
});

const HEADER = 'order_ref,counterparty,amount,currency,expected_date';

async function tenant() {
  const s = await createTenant(t.prisma);
  return {
    ...s,
    csv: (lines: string[] | string) =>
      request(t.app.getHttpServer())
        .post('/v1/expected-payments/csv')
        .set('Authorization', s.auth)
        .attach(
          'file',
          Buffer.from(Array.isArray(lines) ? [HEADER, ...lines].join('\n') : lines),
          'orders.csv',
        ),
    count: () => t.prisma.expectedPayment.count({ where: { tenantId: s.tenantId } }),
    balance: async (code: string) => (await api(t.app, s.auth).balance(code)).body.balance as string,
  };
}

describe('expected payments from CSV', () => {
  it('stores the rows and recognises them in the ledger, like the JSON endpoint', async () => {
    const s = await tenant();
    const res = await s.csv([
      'ord-1,courier_a,100.00,PKR,2026-11-05',
      ' ORD-2 ,courier_a,"1,250.50",PKR,2026-11-06',
      'ORD-3,psp_x,40,PKR,2026-11-06',
    ]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 3, unchanged: 0 });

    const stored = await t.prisma.expectedPayment.findMany({
      where: { tenantId: s.tenantId },
      orderBy: { orderRef: 'asc' },
      select: { orderRef: true, counterparty: true, amountMinor: true },
    });
    expect(stored).toEqual([
      { orderRef: 'ORD-1', counterparty: 'courier_a', amountMinor: 10000n },
      { orderRef: 'ORD-2', counterparty: 'courier_a', amountMinor: 125050n },
      { orderRef: 'ORD-3', counterparty: 'psp_x', amountMinor: 4000n },
    ]);
    expect(await s.balance('receivable:courier_a')).toBe('1350.50');
    expect(await s.balance('receivable:psp_x')).toBe('40.00');
  });

  it('treats the same file again as a no-op, and a changed amount as a conflict', async () => {
    const s = await tenant();
    const rows = ['ORD-1,courier_a,100.00,PKR,2026-11-05'];
    expect((await s.csv(rows)).body).toEqual({ created: 1, unchanged: 0 });
    expect((await s.csv(rows)).body).toEqual({ created: 0, unchanged: 1 });

    const changed = await s.csv(['ORD-1,courier_a,90.00,PKR,2026-11-05']);
    expect(changed.status).toBe(409);
    expect(await s.balance('receivable:courier_a')).toBe('100.00');
  });

  it('rejects the whole file and names the lines when any row is invalid', async () => {
    const s = await tenant();
    const res = await s.csv([
      'ORD-1,courier_a,100.00,PKR,2026-11-05',
      'ORD-2,courier_a,-5,PKR,2026-11-05',
      'ORD-3,courier_z,10,PKR,2026-11-05',
      'ORD-4,courier_a,10,USD,2026-11-05',
      'ORD-5,courier_a,10,PKR,05/11/2026',
    ]);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'bad_request',
      message: '4 invalid row(s); nothing was stored',
    });
    expect(res.body.error.details.errors.map((e: string) => e.split(':')[0])).toEqual([
      'line 3',
      'line 4',
      'line 5',
      'line 6',
    ]);
    expect(res.body.error.details.errors[2]).toContain('currency must be PKR');
    expect(await s.count()).toBe(0);
  });

  it('rejects the same order twice in one file, and in one JSON request', async () => {
    const s = await tenant();
    const res = await s.csv([
      'ORD-1,courier_a,100.00,PKR,2026-11-05',
      'ord-1 ,courier_a,90.00,PKR,2026-11-05',
    ]);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('line 3 repeats courier_a order ORD-1 from line 2');

    const item = {
      order_ref: 'ORD-9',
      counterparty: 'courier_a',
      currency: 'PKR',
      expected_date: '2026-11-05',
    };
    const json = await api(t.app, s.auth).expected([
      { ...item, amount: '1.00' },
      { ...item, amount: '2.00' },
    ]);
    expect(json.status).toBe(400);
    expect(json.body.error.message).toBe('items[1] repeats courier_a order ORD-9 from items[0]');
    expect(await s.count()).toBe(0);
  });

  it('rejects a missing column, an empty file, no file and too many rows', async () => {
    const s = await tenant();
    const missing = await s.csv('order_ref,counterparty,amount,currency\nORD-1,courier_a,1,PKR\n');
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toContain('missing columns: expected_date');
    expect((await s.csv([])).status).toBe(400);

    const noFile = await request(t.app.getHttpServer())
      .post('/v1/expected-payments/csv')
      .set('Authorization', s.auth);
    expect(noFile.status).toBe(400);

    const tooMany = Array.from({ length: 5001 }, (_, i) => `ORD-${i},courier_a,1.00,PKR,2026-11-05`);
    const big = await s.csv(tooMany);
    expect(big.status).toBe(400);
    expect(big.body.error.message).toBe('more than 5000 rows; split the file');
    expect(await s.count()).toBe(0);
  });

  it('accepts exactly 5000 rows', async () => {
    const s = await tenant();
    const rows = Array.from({ length: 5000 }, (_, i) => `ORD-${i},courier_a,1.00,PKR,2026-11-05`);
    const res = await s.csv(rows);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 5000, unchanged: 0 });
    expect(await s.balance('receivable:courier_a')).toBe('5000.00');
  });

  it('refuses a file over 2 MB before parsing it', async () => {
    const s = await tenant();
    const res = await s.csv(`${HEADER}\n${'x'.repeat(2 * 1024 * 1024)}\n`);
    expect(res.status).toBe(413);
  });

  it('needs an API key', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/v1/expected-payments/csv')
      .attach('file', Buffer.from(`${HEADER}\nORD-1,courier_a,1,PKR,2026-11-05\n`), 'orders.csv');
    expect(res.status).toBe(401);
  });
});
