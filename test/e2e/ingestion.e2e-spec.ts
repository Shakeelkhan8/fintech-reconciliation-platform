import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getQueueToken } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import request from 'supertest';
import { sha256 } from '../../src/core/hash.js';
import { storedFilePath } from '../../src/ingestion/ingestion.paths.js';
import { DeskProcessor } from '../../src/desk/desk.processor.js';
import { IngestionProcessor } from '../../src/ingestion/ingestion.processor.js';
import { IngestionRunner } from '../../src/ingestion/ingestion.runner.js';
import { INGESTION_QUEUE, ingestJobId, type IngestJobData } from '../../src/ingestion/ingestion.queue.js';
import {
  api,
  courierA,
  createTenant,
  MAX_UPLOAD_BYTES,
  startApp,
  upload,
  waitForStatus,
  type TestApp,
} from './harness.js';

const SAMPLE = await readFile('fixtures/formats/courier_a/sample.csv');
const COURIER_B = await readFile('fixtures/formats/courier_b/sample.xlsx');
const PSP_X = await readFile('fixtures/formats/psp_x/sample.csv');

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
});
afterAll(async () => {
  await t?.close();
});

const countRows = (tenantId: string) => t.prisma.externalTransaction.count({ where: { tenantId } });

describe('upload + ingest courier_a', () => {
  it('ingests the sample: 3 rows stored, 3 rows rejected with reasons, TOTAL skipped', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);

    const res = await upload(t.app, auth, SAMPLE);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'received', duplicate: false });

    const file = await waitForStatus(t.app, auth, res.body.id);
    expect(file).toMatchObject({
      status: 'parsed',
      rowsTotal: 6,
      rowsInserted: 3,
      rowsRejected: 3,
      rowsDuplicate: 0,
      rowsSkipped: 1,
      error: null,
    });
    expect(file.rowErrors.map((e: { rowNumber: number; reason: string }) => [e.rowNumber, e.reason])).toEqual(
      [
        [7, 'invalid_amount'],
        [8, 'arithmetic_mismatch'],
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
        status: true,
      },
    });
    expect(stored).toEqual([
      {
        naturalKey: 'CPR-2026-001234|CA10293847',
        reference: 'ORD-55821',
        grossMinor: 345000n,
        feeMinor: 20880n,
        netMinor: 324120n,
        status: 'unmatched',
      },
      {
        naturalKey: 'CPR-2026-001234|CA10293848',
        reference: 'ORD-55822',
        grossMinor: 120000n,
        feeMinor: 17400n,
        netMinor: 102600n,
        status: 'unmatched',
      },
      {
        naturalKey: 'CPR-2026-001234|CA10293849',
        reference: null,
        grossMinor: 200000n,
        feeMinor: 17400n,
        netMinor: 182600n,
        status: 'unmatched',
      },
    ]);
  });

  it('uploading the same bytes again is a no-op: same id, 200, nothing new stored', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const first = await upload(t.app, auth, SAMPLE);
    await waitForStatus(t.app, auth, first.body.id);

    const again = await upload(t.app, auth, SAMPLE);

    expect(again.status).toBe(200);
    expect(again.body).toEqual({ id: first.body.id, status: 'parsed', duplicate: true });
    expect(await t.prisma.ingestionFile.count({ where: { tenantId } })).toBe(1);
    expect(await countRows(tenantId)).toBe(3);
  });

  it('five concurrent uploads of one new file create exactly one ingestion', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);

    const responses = await Promise.all(Array.from({ length: 5 }, () => upload(t.app, auth, SAMPLE)));

    expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 200, 200, 200, 202]);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    await waitForStatus(t.app, auth, responses[0].body.id);
    expect(await t.prisma.ingestionFile.count({ where: { tenantId } })).toBe(1);
    expect(await countRows(tenantId)).toBe(3);
  });

  it('an overlapping export (different bytes, same rows) stores nothing new', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const lines = [
      'CPR-9,TRK-1,ORD-1,100,10,0,90,01/11/2026,02/11/2026',
      'CPR-9,TRK-2,ORD-2,200,10,0,190,01/11/2026,02/11/2026',
    ];
    const first = await upload(t.app, auth, courierA(lines, 'export 1'));
    await waitForStatus(t.app, auth, first.body.id);

    const overlap = await upload(
      t.app,
      auth,
      courierA([...lines, 'CPR-9,TRK-3,ORD-3,300,10,0,290,01/11/2026,02/11/2026'], 'export 2'),
    );
    expect(overlap.status).toBe(202);
    const file = await waitForStatus(t.app, auth, overlap.body.id);

    expect(file).toMatchObject({
      status: 'parsed',
      rowsTotal: 3,
      rowsInserted: 1,
      rowsDuplicate: 2,
      rowsRejected: 0,
    });
    expect(await countRows(tenantId)).toBe(3);
  });

  it('a changed duplicate is reported and never applied: the first version stays', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const original = await upload(
      t.app,
      auth,
      courierA(['CPR-7,TRK-1,ORD-1,100,10,0,90,01/11/2026,02/11/2026']),
    );
    await waitForStatus(t.app, auth, original.body.id);

    const changed = await upload(
      t.app,
      auth,
      courierA(['CPR-7,TRK-1,ORD-1,150,10,0,140,01/11/2026,02/11/2026'], 'resent'),
    );
    const file = await waitForStatus(t.app, auth, changed.body.id);

    expect(file).toMatchObject({ rowsTotal: 1, rowsInserted: 0, rowsRejected: 1, rowsDuplicate: 0 });
    expect(file.rowErrors).toEqual([
      expect.objectContaining({ rowNumber: 4, reason: 'conflicting_duplicate' }),
    ]);
    const stored = await t.prisma.externalTransaction.findMany({
      where: { tenantId },
      select: { grossMinor: true },
    });
    expect(stored).toEqual([{ grossMinor: 10000n }]);
  });

  describe('a changed duplicate of a matched and posted line', () => {
    const ACTOR = 'ops@example.com';

    async function matchedThenChanged() {
      const tenant = await createTenant(t.prisma);
      const http = api(t.app, tenant.auth);
      const expected = await http.expected([
        {
          order_ref: 'ORD-1',
          counterparty: 'courier_a',
          amount: '100.00',
          currency: 'PKR',
          expected_date: '2026-11-01',
        },
      ]);
      expect(expected.status).toBe(200);
      const original = await upload(
        t.app,
        tenant.auth,
        courierA(['CPR-7,TRK-1,ORD-1,100,10,0,90,01/11/2026,02/11/2026']),
      );
      await waitForStatus(t.app, tenant.auth, original.body.id);
      const line = await waitForLine(tenant.tenantId, 'matched');
      const entriesBefore = await t.prisma.ledgerEntry.count({ where: { tenantId: tenant.tenantId } });

      const changed = await upload(
        t.app,
        tenant.auth,
        courierA(['CPR-7,TRK-1,ORD-1,150,10,0,140,01/11/2026,02/11/2026'], 'resent'),
      );
      await waitForStatus(t.app, tenant.auth, changed.body.id);
      const list = await http.exceptions('?type=conflicting_duplicate');
      expect(list.status).toBe(200);
      expect(list.body.items).toHaveLength(1);
      return { tenant, line, entriesBefore, fileId: changed.body.id as string, exc: list.body.items[0] };
    }

    async function waitForLine(tenantId: string, status: string) {
      for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
        const line = await t.prisma.externalTransaction.findFirst({ where: { tenantId } });
        if (line?.status === status) return line;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`line never reached ${status}`);
    }

    const resolve = (auth: string, id: string, body: object) =>
      request(t.app.getHttpServer())
        .post(`/v1/exceptions/${id}/resolve`)
        .set('Authorization', auth)
        .send(body);

    it('opens an exception in the queue showing both versions, and leaves the line and the ledger alone', async () => {
      const { tenant, line, entriesBefore, fileId, exc } = await matchedThenChanged();

      expect(exc).toMatchObject({
        type: 'conflicting_duplicate',
        status: 'open',
        externalTransactionId: line.id,
        details: {
          file_id: fileId,
          row_number: 4,
          stored: { gross: '100.00', net: '90.00', reference: 'ORD-1' },
          received: { gross: '150.00', net: '140.00', reference: 'ORD-1' },
        },
      });
      const after = await t.prisma.externalTransaction.findUniqueOrThrow({ where: { id: line.id } });
      expect(after).toMatchObject({ status: 'matched', grossMinor: 10000n });
      expect(await t.prisma.ledgerEntry.count({ where: { tenantId: tenant.tenantId } })).toBe(entriesBefore);
      const opened = await t.prisma.outboxEvent.count({
        where: { tenantId: tenant.tenantId, type: 'exception.opened' },
      });
      expect(opened).toBe(1);
    });

    it('can only be dismissed, which keeps the matched line as it is', async () => {
      const { tenant, line, exc } = await matchedThenChanged();

      const match = await resolve(tenant.auth, exc.id, {
        resolution: 'manual_match',
        expected_payment_id: exc.id,
        actor: ACTOR,
      });
      expect(match.status).toBe(422);
      expect(match.body.error).toMatchObject({
        code: 'unprocessable',
        message: expect.stringMatching(/can only be dismissed/),
      });

      const dismiss = await resolve(tenant.auth, exc.id, {
        resolution: 'dismiss',
        note: 'courier confirmed the first statement',
        actor: ACTOR,
      });
      expect(dismiss.status).toBe(200);
      expect(dismiss.body).toMatchObject({ status: 'resolved', resolution: 'dismiss' });
      const after = await t.prisma.externalTransaction.findUniqueOrThrow({ where: { id: line.id } });
      expect(after.status).toBe('matched');
    });

    it('dismissing it leaves a line that has its own open exception in that exception', async () => {
      const tenant = await createTenant(t.prisma);
      const http = api(t.app, tenant.auth);
      await http.expected([
        {
          order_ref: 'ORD-1',
          counterparty: 'courier_a',
          amount: '120.00',
          currency: 'PKR',
          expected_date: '2026-11-01',
        },
      ]);
      const original = await upload(
        t.app,
        tenant.auth,
        courierA(['CPR-7,TRK-1,ORD-1,100,10,0,90,01/11/2026,02/11/2026']),
      );
      await waitForStatus(t.app, tenant.auth, original.body.id);
      const line = await waitForLine(tenant.tenantId, 'exception'); // short paid: amount_mismatch
      const changed = await upload(
        t.app,
        tenant.auth,
        courierA(['CPR-7,TRK-1,ORD-1,150,10,0,140,01/11/2026,02/11/2026'], 'resent'),
      );
      await waitForStatus(t.app, tenant.auth, changed.body.id);
      const [dup] = (await http.exceptions('?type=conflicting_duplicate')).body.items;

      expect(
        (await resolve(tenant.auth, dup.id, { resolution: 'dismiss', note: 'checked', actor: ACTOR })).status,
      ).toBe(200);
      expect((await t.prisma.externalTransaction.findUniqueOrThrow({ where: { id: line.id } })).status).toBe(
        'exception',
      );
      const [short] = (await http.exceptions('?type=amount_mismatch')).body.items;
      expect(short).toMatchObject({ status: 'open', externalTransactionId: line.id });
    });

    it('is opened once, even when the ingestion job runs again after it was resolved', async () => {
      const { tenant, fileId, exc } = await matchedThenChanged();
      await resolve(tenant.auth, exc.id, { resolution: 'dismiss', note: 'checked', actor: ACTOR });

      await t.prisma.ingestionFile.update({ where: { id: fileId }, data: { status: 'parsing' } });
      await t.worker.get(IngestionRunner).run(fileId);

      const all = await t.prisma.reconException.findMany({
        where: { tenantId: tenant.tenantId, type: 'conflicting_duplicate' },
      });
      expect(all).toHaveLength(1);
    });

    it('gets no desk proposal: no desk action applies to it', async () => {
      const { exc } = await matchedThenChanged();
      expect(await t.worker.get(DeskProcessor).queueMissing()).not.toContain(exc.id);
    });
  });

  it('a file with a wrong header ends failed without retrying', async () => {
    const { auth } = await createTenant(t.prisma);
    const res = await upload(t.app, auth, 't1\nt2\nCPR No,Tracking No,COD Amount\nCPR-1,TRK-1,100\n');

    const file = await waitForStatus(t.app, auth, res.body.id);

    expect(file.status).toBe('failed');
    expect(file.error).toMatch(/missing columns: Order Ref/);
  });
});

describe('at-least-once safety of the ingest job', () => {
  /** Stores a file and its ingestion row without enqueueing, so the test drives the runner. */
  async function storeWithoutEnqueue(tenantId: string, csv: string) {
    const sha = sha256(csv);
    const path = storedFilePath(t.uploadDir, tenantId, sha);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, csv);
    const file = await t.prisma.ingestionFile.create({
      data: {
        tenantId,
        source: 'courier_a',
        fileSha256: sha,
        originalFilename: 'big.csv',
        sizeBytes: csv.length,
      },
    });
    return file.id;
  }

  const bigFile = (n: number) =>
    courierA(
      Array.from({ length: n }, (_, i) => `CPR-B,TRK-${i},ORD-${i},100,10,0,90,01/11/2026,02/11/2026`),
      `big ${n}`,
    );

  it('a crash after the first chunk, then a retry, ends with every row stored once', async () => {
    const { tenantId } = await createTenant(t.prisma);
    const fileId = await storeWithoutEnqueue(tenantId, bigFile(1200)); // 3 chunks of 500

    const runner = t.runner as unknown as { flush: (...args: unknown[]) => Promise<void> };
    const realFlush = runner.flush.bind(t.runner);
    let calls = 0;
    const spy = vi.spyOn(runner, 'flush').mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error('simulated crash');
      return realFlush(...args);
    });
    await expect(t.runner.run(fileId)).rejects.toThrow('simulated crash');
    spy.mockRestore();

    expect(await countRows(tenantId)).toBe(500);
    expect((await t.prisma.ingestionFile.findUniqueOrThrow({ where: { id: fileId } })).status).toBe(
      'parsing',
    );

    await t.runner.run(fileId);

    expect(await countRows(tenantId)).toBe(1200);
    expect(await t.prisma.ingestionFile.findUniqueOrThrow({ where: { id: fileId } })).toMatchObject({
      status: 'parsed',
      rowsTotal: 1200,
      rowsInserted: 1200,
      rowsDuplicate: 0,
      rowsRejected: 0,
    });
  });

  it('the sweep re-enqueues an upload whose job was lost, and leaves recent or finished ones alone', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const line = 'CPR-S,TRK-1,ORD-S1,100,10,0,90,01/11/2026,02/11/2026';
    const lost = await storeWithoutEnqueue(tenantId, courierA([line], 'lost'));
    const recent = await storeWithoutEnqueue(tenantId, courierA([line], 'recent'));
    const failed = await storeWithoutEnqueue(tenantId, courierA([line], 'failed'));
    await t.prisma.ingestionFile.update({ where: { id: failed }, data: { status: 'failed' } });
    await t.prisma.$executeRaw`
      UPDATE ingestion_files SET updated_at = now() - interval '10 minutes'
      WHERE id = ANY(${[lost, failed]}::uuid[])`;

    const sweep = { data: { kind: 'sweep' } } as Job<IngestJobData>;
    await t.worker.get(IngestionProcessor).process(sweep);

    expect((await waitForStatus(t.app, auth, lost)).status).toBe('parsed');
    const queue = t.worker.get<Queue>(getQueueToken(INGESTION_QUEUE));
    // Prioritized like an upload: a job without a priority would jump every tenant's queue.
    expect((await queue.getJob(ingestJobId(lost)))?.opts.priority).toBe(1);
    expect(await queue.getJob(ingestJobId(recent))).toBeUndefined();
    expect(await queue.getJob(ingestJobId(failed))).toBeUndefined();
    expect((await t.prisma.ingestionFile.findUniqueOrThrow({ where: { id: recent } })).status).toBe(
      'received',
    );
  });

  it('two concurrent runs of the same job store every row once and report the same counts', async () => {
    const { tenantId } = await createTenant(t.prisma);
    const fileId = await storeWithoutEnqueue(tenantId, bigFile(1100));

    await Promise.all([t.runner.run(fileId), t.runner.run(fileId)]);

    expect(await countRows(tenantId)).toBe(1100);
    expect(await t.prisma.ingestionFile.findUniqueOrThrow({ where: { id: fileId } })).toMatchObject({
      status: 'parsed',
      rowsInserted: 1100,
      rowsDuplicate: 0,
      rowsRejected: 0,
    });
  });
});

describe('error responses', () => {
  const http = () => request(t.app.getHttpServer());

  it('use one shape everywhere, with the request id the caller sent', async () => {
    const res = await http().get('/v1/exceptions').set('x-request-id', 'req-err-1');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: { code: 'unauthorized', message: expect.any(String), request_id: 'req-err-1' },
    });
    expect(res.headers['x-request-id']).toBe('req-err-1');
  });

  it('cover failures outside the controllers: a malformed JSON body and an unknown route', async () => {
    const { auth } = await createTenant(t.prisma);
    const malformed = await http()
      .post('/v1/expected-payments')
      .set('Authorization', auth)
      .set('content-type', 'application/json')
      .send('{"items": [');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toMatchObject({ code: 'bad_request', request_id: expect.any(String) });

    const unknown = await http().get('/v1/nothing-here').set('Authorization', auth);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toMatchObject({ code: 'not_found' });
  });
});

describe('auth, tenant isolation and input limits', () => {
  it('returns a request id on every response, keeping a well-formed one from the caller', async () => {
    const http = () => request(t.app.getHttpServer());
    expect((await http().get('/v1/exceptions')).headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const given = await http().get('/v1/exceptions').set('x-request-id', 'support-ticket-42');
    expect(given.status).toBe(401);
    expect(given.headers['x-request-id']).toBe('support-ticket-42');
  });

  it('another tenant cannot see an ingestion (404), and bad or missing keys get 401', async () => {
    const a = await createTenant(t.prisma, 'A');
    const b = await createTenant(t.prisma, 'B');
    const res = await upload(t.app, a.auth, SAMPLE);
    const http = request(t.app.getHttpServer());

    expect((await http.get(`/v1/ingestions/${res.body.id}`).set('Authorization', b.auth)).status).toBe(404);
    expect((await http.get(`/v1/ingestions/${res.body.id}`)).status).toBe(401);
    expect(
      (
        await http
          .get(`/v1/ingestions/${res.body.id}`)
          .set('Authorization', 'Bearer rk_notarealkeynotarealkey')
      ).status,
    ).toBe(401);
    expect((await upload(t.app, 'Bearer rk_notarealkeynotarealkey', SAMPLE)).status).toBe(401);
  });

  it('a revoked key gets 401', async () => {
    const a = await createTenant(t.prisma);
    await t.prisma.apiKey.updateMany({ where: { tenantId: a.tenantId }, data: { revokedAt: new Date() } });

    expect((await upload(t.app, a.auth, SAMPLE)).status).toBe(401);
  });

  it('rejects an unsupported source, a missing file, an empty file and an oversized file', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const http = request(t.app.getHttpServer());

    expect((await upload(t.app, auth, SAMPLE, 'nope')).status).toBe(400);
    expect(
      (await http.post('/v1/ingestions').set('Authorization', auth).field('source', 'courier_a')).status,
    ).toBe(400);
    expect((await upload(t.app, auth, '')).status).toBe(400);
    expect((await upload(t.app, auth, Buffer.alloc(MAX_UPLOAD_BYTES + 1, 'a'))).status).toBe(413);
    expect((await http.get('/v1/ingestions/not-a-uuid').set('Authorization', auth)).status).toBe(400);
    expect(await t.prisma.ingestionFile.count({ where: { tenantId } })).toBe(0);
  });
});

describe('full flow through the queues', () => {
  it('upload + expected payments: the background worker matches all three lines and the receivable clears', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const http = api(t.app, auth);
    const res = await upload(t.app, auth, SAMPLE);
    await waitForStatus(t.app, auth, res.body.id);

    const created = await http.expected([
      {
        order_ref: 'ORD-55821',
        counterparty: 'courier_a',
        amount: '3450.00',
        currency: 'PKR',
        expected_date: '2026-11-05',
      },
      {
        order_ref: 'ORD-55822',
        counterparty: 'courier_a',
        amount: '1200.00',
        currency: 'PKR',
        expected_date: '2026-11-06',
      },
      // The sample's third line has no order ref: pass 2 matches it on amount and date.
      {
        order_ref: 'ORD-55823',
        counterparty: 'courier_a',
        amount: '2000.00',
        currency: 'PKR',
        expected_date: '2026-11-06',
      },
    ]);
    expect(created.body).toEqual({ created: 3, unchanged: 0 });

    const deadline = Date.now() + 20_000;
    while ((await t.prisma.match.count({ where: { tenantId } })) < 3) {
      if (Date.now() > deadline) throw new Error('worker did not match all lines in time');
      await new Promise((r) => setTimeout(r, 100));
    }

    const passes = await t.prisma.match.findMany({
      where: { tenantId },
      select: { pass: true },
      orderBy: { pass: 'asc' },
    });
    expect(passes.map((p) => p.pass)).toEqual([1, 1, 2]);
    expect((await http.balance('receivable:courier_a')).body.balance).toBe('0.00');
    // Net 3241.20 + 1026.00 + 1826.00 to the bank; fees 208.80 + 174.00 + 174.00. Together: gross 6650.00.
    expect((await http.balance('bank')).body.balance).toBe('6093.20');
    expect((await http.balance('fees:courier_a')).body.balance).toBe('556.80');
  });
});

describe('courier_b and psp_x', () => {
  it('ingests the courier_b workbook: 4 rows stored (one return), 3 rejected', async () => {
    const { auth } = await createTenant(t.prisma);
    const res = await upload(t.app, auth, COURIER_B, 'courier_b', 'payout.xlsx');
    expect(res.status).toBe(202);

    const file = await waitForStatus(t.app, auth, res.body.id);

    expect(file).toMatchObject({
      status: 'parsed',
      rowsTotal: 7,
      rowsInserted: 4,
      rowsRejected: 3,
      rowsSkipped: 0,
    });
  });

  it('marks a courier_b upload that is not a real xlsx as failed', async () => {
    const { auth } = await createTenant(t.prisma);
    const res = await upload(t.app, auth, 'not a zip file', 'courier_b', 'payout.xlsx');

    const file = await waitForStatus(t.app, auth, res.body.id);

    expect(file.status).toBe('failed');
    expect(file.error).toMatch(/not a valid xlsx/);
  });

  it('ingests psp_x and matches a card charge: receivable clears, fee and card sales posted', async () => {
    const { tenantId, auth } = await createTenant(t.prisma);
    const http = api(t.app, auth);
    const res = await upload(t.app, auth, PSP_X, 'psp_x');
    const file = await waitForStatus(t.app, auth, res.body.id);
    expect(file).toMatchObject({
      status: 'parsed',
      rowsTotal: 5,
      rowsInserted: 2,
      rowsRejected: 3,
      rowsSkipped: 1,
    });

    await http.expected([
      {
        order_ref: 'ORD-55900',
        counterparty: 'psp_x',
        amount: '5000.00',
        currency: 'PKR',
        expected_date: '2026-11-10',
      },
    ]);
    const deadline = Date.now() + 20_000;
    while ((await t.prisma.match.count({ where: { tenantId } })) < 1) {
      if (Date.now() > deadline) throw new Error('worker did not match the charge in time');
      await new Promise((r) => setTimeout(r, 100));
    }

    expect((await http.balance('receivable:psp_x')).body.balance).toBe('0.00');
    expect((await http.balance('fees:psp_x')).body.balance).toBe('145.00');
    expect((await http.balance('sales:card')).body.balance).toBe('-5000.00');
  });
});
