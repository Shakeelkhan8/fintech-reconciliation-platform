// Messy statements through the whole path: upload, queue, worker, database, file report.
import request from 'supertest';
import { createTenant, startApp, upload, waitForStatus, type TestApp } from './harness.js';

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
});
afterAll(async () => {
  await t?.close();
});

// One title line (two expected), a header in lower case, and every kind of row a real export has.
const MESSY = [
  'Courier A - Remittance Statement (SYNTHETIC)',
  'cpr no,tracking no,order ref,cod amount,delivery charges,gst,net payable,delivered on,remitted on,remarks',
  'C1,T1,ORD-1,"1,20,000",100,0,"1,19,900",1/11/2026,2/11/2026,lakh grouping and 1-digit dates',
  'C1,T2,ord-2,Rs 1200,Rs.150,24,PKR 1026,06/11/2026,12/11/2026,currency markers',
  'C1,T3,ORD-3,500,50,0,450,06/11/2026,12/11/2026,,', // trailing commas
  'C1,T4,ORD-4,500,50,0,450,12/11/2026', // two cells missing
  'C1,T5,ORD-5,$500,50,0,450,06/11/2026,12/11/2026,dollars on a PKR statement',
  'C1,T6,ORD-6,500,,0,500,06/11/2026,12/11/2026,blank charges',
  'C1,T7,ORD-7,500,50,0,450,31/02/2026,12/11/2026,impossible date',
  '',
  'TOTAL,,,,,,"1,21,826.00",,,',
].join('\r\n');

describe('a messy courier statement, end to end', () => {
  it('stores the readable rows exactly, reports each bad row, and still finishes the file', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const res = await upload(t.app, auth, MESSY);
    expect(res.status).toBe(202);
    const file = await waitForStatus(t.app, auth, res.body.id);

    expect(file).toMatchObject({
      status: 'parsed',
      rowsTotal: 7, // the TOTAL line is skipped, not counted
      rowsInserted: 3,
      rowsRejected: 4,
      rowsSkipped: 1,
    });
    expect(file.rowErrors.map((e: { rowNumber: number; reason: string }) => [e.rowNumber, e.reason])).toEqual(
      [
        [6, 'malformed_row'],
        [7, 'invalid_amount'],
        [8, 'invalid_amount'],
        [9, 'invalid_date'],
      ],
    );

    const stored = await t.prisma.externalTransaction.findMany({
      where: { tenantId },
      orderBy: { naturalKey: 'asc' },
      select: {
        naturalKey: true,
        reference: true,
        grossMinor: true,
        feeMinor: true,
        netMinor: true,
        valueDate: true,
      },
    });
    expect(stored.map((s) => ({ ...s, valueDate: s.valueDate.toISOString().slice(0, 10) }))).toEqual([
      {
        naturalKey: 'C1|T1',
        reference: 'ORD-1',
        grossMinor: 12000000n,
        feeMinor: 10000n,
        netMinor: 11990000n,
        valueDate: '2026-11-02',
      },
      {
        naturalKey: 'C1|T2',
        reference: 'ORD-2',
        grossMinor: 120000n,
        feeMinor: 17400n,
        netMinor: 102600n,
        valueDate: '2026-11-12',
      },
      {
        naturalKey: 'C1|T3',
        reference: 'ORD-3',
        grossMinor: 50000n,
        feeMinor: 5000n,
        netMinor: 45000n,
        valueDate: '2026-11-12',
      },
    ]);

    // The same bytes again are a no-op, and the rows keep their identity.
    const again = await upload(t.app, auth, MESSY);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: res.body.id, duplicate: true });
  });

  it.each([
    ['title lines without a header', 'Courier A statement\nMerchant: Demo\n', /missing columns/],
    [
      'a UTF-16 export',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('CPR No,Tracking No\n', 'utf16le')]),
      /UTF-16/,
    ],
  ])(
    'fails %s with a reason the uploader can act on, instead of a silent empty result',
    async (_name, body, message) => {
      const { auth } = await createTenant(t.prisma);
      const res = await upload(t.app, auth, body as string);
      const file = await waitForStatus(t.app, auth, res.body.id);
      expect(file.status).toBe('failed');
      expect(file.error).toMatch(message);
    },
  );
});

describe('an empty upload', () => {
  it('is refused before anything is queued', async () => {
    const { auth } = await createTenant(t.prisma);
    const res = await upload(t.app, auth, '');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('file is empty');
  });
});

describe('a messy expected-payments spreadsheet', () => {
  it('accepts currency markers and lakh grouping, and names every bad line', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const csv = (lines: string[]) =>
      request(t.app.getHttpServer())
        .post('/v1/expected-payments/csv')
        .set('Authorization', auth)
        .attach('file', Buffer.from(lines.join('\n')), 'orders.csv');
    const header = 'Order_Ref,Counterparty,Amount,Currency,Expected_Date';

    const bad = await csv([
      header,
      'ORD-1,courier_a,"Rs 1,20,000",PKR,2026-11-05',
      'ORD-2,courier_a,$5,PKR,2026-11-05',
      'ORD-3,courier_a',
    ]);
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.errors).toEqual([
      'line 3: amount must be a positive decimal string',
      'line 4: 2 cells, the header has 5',
    ]);

    const good = await csv([
      header,
      'ORD-1,courier_a,"Rs 1,20,000",PKR,2026-11-05',
      'ORD-2,courier_a,500 PKR,PKR,2026-11-05',
    ]);
    expect(good.status).toBe(200);
    expect(good.body).toEqual({ created: 2, unchanged: 0 });
    const amounts = await t.prisma.expectedPayment.findMany({
      where: { tenantId },
      orderBy: { orderRef: 'asc' },
      select: { orderRef: true, amountMinor: true },
    });
    expect(amounts).toEqual([
      { orderRef: 'ORD-1', amountMinor: 12000000n },
      { orderRef: 'ORD-2', amountMinor: 50000n },
    ]);
  });

  it('keeps the JSON API strict: a currency marker is not a decimal string', async () => {
    const { auth } = await createTenant(t.prisma);
    const res = await request(t.app.getHttpServer())
      .post('/v1/expected-payments')
      .set('Authorization', auth)
      .send({
        items: [
          {
            order_ref: 'ORD-1',
            counterparty: 'courier_a',
            amount: 'Rs 100',
            currency: 'PKR',
            expected_date: '2026-11-05',
          },
        ],
      });
    expect(res.status).toBe(400);
  });
});
