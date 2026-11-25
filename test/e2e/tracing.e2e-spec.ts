import { spans } from './tracing-setup.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getQueueToken } from '@nestjs/bullmq';
import { SpanKind, trace } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { MATCHING_QUEUE, matchJobId } from '../../src/matching/matching.queue.js';
import {
  api,
  courierA,
  createTenant,
  seedExternal,
  startApp,
  upload,
  waitForStatus,
  type TestApp,
} from './harness.js';

let t: TestApp;
let receiver: Server;
let receiverUrl: string;
const received: string[] = [];

beforeAll(async () => {
  t = await startApp();
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push(body);
      res.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
});

afterAll(async () => {
  receiver?.close();
  await t?.close();
});

async function until(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const isRoot = (s: ReadableSpan) => !s.parentSpanContext;
const queueOf = (s: ReadableSpan) => s.attributes['bullmq.queue.name'];

describe('tracing', () => {
  it('follows an upload from the request through ingestion, matching and the webhook delivery', async () => {
    const tenant = await createTenant(t.prisma);
    const hook = await request(t.app.getHttpServer())
      .post('/v1/webhook-endpoints')
      .set('Authorization', tenant.auth)
      .send({ url: `${receiverUrl}/hook`, event_types: ['remittance.matched'] });
    expect(hook.status).toBe(201);
    const order = await api(t.app, tenant.auth).expected([
      {
        order_ref: 'ORD-T1',
        counterparty: 'courier_a',
        amount: '100.00',
        currency: 'PKR',
        expected_date: '2026-11-01',
      },
    ]);
    expect(order.status).toBe(200);

    // Match jobs are one per tenant: let this request's run finish so the upload starts its own.
    const matching = t.worker.get<Queue>(getQueueToken(MATCHING_QUEUE));
    await until(
      async () => !(await matching.getDeduplicationJobId(matchJobId(tenant.tenantId))),
      'the first match run',
    );

    const res = await upload(
      t.app,
      tenant.auth,
      courierA(['CPR-1,TRK-1,ORD-T1,100,10,0,90,01/11/2026,02/11/2026']),
    );
    expect(res.status).toBe(202);
    await waitForStatus(t.app, tenant.auth, res.body.id);
    await until(() => received.some((b) => b.includes('remittance.matched')), 'the webhook delivery');

    const server = spans
      .getFinishedSpans()
      .find((s) => s.kind === SpanKind.SERVER && s.attributes['http.route'] === '/v1/ingestions');
    expect(server).toBeDefined();
    const traceId = server!.spanContext().traceId;

    // The delivery job ends after the receiver answers; wait for its span too.
    const inTrace = () => spans.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);
    await until(
      () => inTrace().some((s) => s.kind === SpanKind.CONSUMER && queueOf(s) === 'webhooks'),
      'the delivery span',
    );

    const consumers = inTrace().filter((s) => s.kind === SpanKind.CONSUMER);
    expect(new Set(consumers.map(queueOf))).toEqual(new Set(['ingestion', 'matching', 'webhooks']));
    const queries = inTrace().filter((s) => s.attributes['db.system.name'] === 'postgresql');
    expect(queries.length).toBeGreaterThan(0);
    expect(
      queries.some((s) =>
        String(s.attributes['db.query.text']).includes('INSERT INTO external_transactions'),
      ),
    ).toBe(true);
  });

  it('stores no trace on outbox events made by timer-driven work', async () => {
    const tenant = await createTenant(t.prisma);
    await t.prisma.expectedPayment.create({
      data: {
        tenantId: tenant.tenantId,
        orderRef: 'ORD-U1',
        counterparty: 'courier_a',
        amountMinor: 5000n,
        currency: 'PKR',
        expectedDate: new Date('2026-11-01'),
      },
    });
    await seedExternal(t.prisma, tenant.tenantId, [{ reference: 'ORD-U1', gross: 5000n }]);

    // Like the sweep: a root span that is not a request has trace ids but is never recorded.
    await trace.getTracer('test').startActiveSpan('sweep', async (span) => {
      expect(span.isRecording()).toBe(false);
      await t.matcher.runTenant(tenant.tenantId);
      span.end();
    });

    const events = await t.prisma.outboxEvent.findMany({ where: { tenantId: tenant.tenantId } });
    expect(events.map((e) => e.type)).toEqual(['remittance.matched']);
    expect(events.map((e) => e.traceContext)).toEqual([null]);
  });

  it('records SQL without parameter values', () => {
    const queries = spans.getFinishedSpans().filter((s) => s.attributes['db.system.name'] === 'postgresql');
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) {
      expect(Object.keys(q.attributes).filter((k) => /param|values/i.test(k))).toEqual([]);
    }
  });

  it('records only traces that start at a request, not the relay, the sweep or queue polling', async () => {
    await new Promise((r) => setTimeout(r, 2_500)); // a few relay runs
    const all = spans.getFinishedSpans();
    const requestTraces = new Set(
      all.filter((s) => isRoot(s) && s.kind === SpanKind.SERVER).map((s) => s.spanContext().traceId),
    );
    expect(requestTraces.size).toBeGreaterThan(0);
    expect(all.filter((s) => !requestTraces.has(s.spanContext().traceId)).map((s) => s.name)).toEqual([]);
  });

  it('names the trace in an error response, so a report from the caller leads to it', async () => {
    const tenant = await createTenant(t.prisma);
    const res = await request(t.app.getHttpServer())
      .post('/v1/exceptions/00000000-0000-4000-8000-000000000000/assign')
      .set('Authorization', tenant.auth)
      .send({ assignee: 'ops', actor: 'ops' });
    expect(res.status).toBe(404);
    const traceId = res.body.error.trace_id as string;
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    await until(
      () =>
        spans
          .getFinishedSpans()
          .some((s) => isRoot(s) && s.kind === SpanKind.SERVER && s.spanContext().traceId === traceId),
      'the request span of that trace',
    );
  });
});
