import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Queue } from 'bullmq';
import request from 'supertest';
import { inject } from 'vitest';
import { redisConnection } from '../../src/core/config.js';
import { sign } from '../../src/webhooks/delivery.js';
import { api, createTenant, seedExternal, startApp, type TestApp } from './harness.js';

interface Received {
  path: string;
  headers: Record<string, string>;
  body: string;
  event: { id: string; type: string; data: Record<string, unknown> };
}

/** A local endpoint that records every delivery and answers with the next queued status (default 200). */
function startReceiver() {
  const received: Received[] = [];
  const statuses: number[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({
        path: req.url ?? '',
        headers: req.headers as Record<string, string>,
        body,
        event: JSON.parse(body),
      });
      res.statusCode = statuses.shift() ?? 200;
      res.end();
    });
  });
  return new Promise<{ url: string; received: Received[]; statuses: number[]; close: () => void }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        resolve({ url: `http://127.0.0.1:${port}`, received, statuses, close: () => server.close() });
      });
    },
  );
}

async function waitFor<T>(check: () => T | undefined, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

let t: TestApp;
let receiver: Awaited<ReturnType<typeof startReceiver>>;
beforeAll(async () => {
  t = await startApp();
  receiver = await startReceiver();
});
afterAll(async () => {
  receiver?.close();
  await t?.close();
});

/** Each tenant's endpoint gets its own path, so a test can tell which endpoint received what. */
async function tenantWithEndpoint(eventTypes: string[] = []) {
  const tenant = await createTenant(t.prisma);
  const path = `/hook/${tenant.tenantId}`;
  const res = await request(t.app.getHttpServer())
    .post('/v1/webhook-endpoints')
    .set('Authorization', tenant.auth)
    .send({ url: `${receiver.url}${path}`, event_types: eventTypes });
  expect(res.status).toBe(201);
  const endpoint = res.body as { id: string; secret: string };
  return {
    ...tenant,
    http: api(t.app, tenant.auth),
    endpoint,
    deliveries: () => receiver.received.filter((r) => r.path === path),
  };
}

const expectedPayment = (order_ref: string, amount: string) => ({
  order_ref,
  counterparty: 'courier_a',
  amount,
  currency: 'PKR',
  expected_date: '2026-11-05',
});

/** Where a missing delivery got stuck, for the timeout message. */
async function pipelineState(tenantId: string) {
  const queue = (name: string) => new Queue(name, { connection: redisConnection(inject('redisUrl')) });
  const [matching, webhooks] = [queue('matching'), queue('webhooks')];
  try {
    return {
      matches: await t.prisma.match.count({ where: { tenantId } }),
      lines: await t.prisma.externalTransaction.findMany({
        where: { tenantId },
        select: { status: true, nextAttemptAt: true },
      }),
      outbox: await t.prisma.outboxEvent.findMany({
        where: { tenantId },
        select: { type: true, publishedAt: true },
      }),
      unpublishedTotal: await t.prisma.outboxEvent.count({ where: { publishedAt: null } }),
      matchingQueue: await matching.getJobCounts(),
      webhooksQueue: await webhooks.getJobCounts(),
      received: receiver.received.length,
    };
  } finally {
    await Promise.all([matching.close(), webhooks.close()]);
  }
}

const settle = () => new Promise((r) => setTimeout(r, 3_000)); // long enough to match, relay and deliver

describe('webhooks', () => {
  it('delivers remittance.matched, signed so the receiver can verify it', async () => {
    const s = await tenantWithEndpoint();
    expect(s.endpoint.secret).toMatch(/^whsec_/);
    const [line] = await seedExternal(t.prisma, s.tenantId, [
      { reference: 'ORD-1', gross: 10000n, fee: 500n },
    ]);
    await s.http.expected([expectedPayment('ORD-1', '100.00')]); // triggers matching

    const delivery = await waitFor(
      () =>
        s.deliveries().find((r) => r.event.type === 'remittance.matched' && r.event.data.line_id === line),
      'remittance.matched',
    ).catch(async (err) => {
      throw new Error(`${(err as Error).message}; state: ${JSON.stringify(await pipelineState(s.tenantId))}`);
    });

    const { headers, body, event } = delivery;
    expect(headers['webhook-id']).toBe(event.id);
    expect(headers['webhook-signature']).toBe(
      sign(s.endpoint.secret, headers['webhook-id'], Number(headers['webhook-timestamp']), body),
    );
    expect(event.data).toMatchObject({
      pass: 1,
      gross: '100.00',
      fee: '5.00',
      net: '95.00',
      orders: [{ order_ref: 'ORD-1', amount: '100.00' }],
    });
    const outbox = await t.prisma.outboxEvent.findUniqueOrThrow({ where: { eventId: event.id } });
    expect(outbox.publishedAt).not.toBeNull();
  });

  it('retries after a failed delivery with the same event id', async () => {
    const s = await tenantWithEndpoint(['exception.opened']);
    receiver.statuses.push(500);
    const [line] = await seedExternal(t.prisma, s.tenantId, [
      { reference: 'ORD-GONE', gross: 1000n, ageHours: 73 },
    ]);
    await s.http.expected([expectedPayment('ORD-OTHER', '1.00')]); // any new payment triggers a match run

    const deliveries = await waitFor(() => {
      const found = s.deliveries().filter((r) => r.event.data.line_id === line);
      return found.length >= 2 ? found : undefined;
    }, 'a retried exception.opened');

    expect(new Set(deliveries.map((d) => d.event.id)).size).toBe(1);
  });

  it('sends only subscribed event types, and nothing after an endpoint is removed', async () => {
    const s = await tenantWithEndpoint(['exception.opened']);
    await seedExternal(t.prisma, s.tenantId, [{ reference: 'ORD-1', gross: 1000n }]);
    await s.http.expected([expectedPayment('ORD-1', '10.00')]);
    await settle();
    expect(s.deliveries()).toHaveLength(0); // the match happened, but only exception.opened is subscribed

    const removed = await request(t.app.getHttpServer())
      .delete(`/v1/webhook-endpoints/${s.endpoint.id}`)
      .set('Authorization', s.auth);
    expect(removed.status).toBe(204);
    await seedExternal(t.prisma, s.tenantId, [{ reference: 'ORD-GONE', gross: 1000n, ageHours: 73 }]);
    await s.http.expected([expectedPayment('ORD-2', '2.00')]);
    await settle();
    expect(s.deliveries()).toHaveLength(0);
  });

  it("delivers a tenant's events only to that tenant's endpoints", async () => {
    const a = await tenantWithEndpoint();
    const b = await tenantWithEndpoint();
    // One statement, so both events are always relayed in the same batch: the case where
    // a missing tenant filter would leak.
    await t.prisma.$executeRaw`
      INSERT INTO outbox_events (tenant_id, type, payload)
      VALUES (${a.tenantId}::uuid, 'exception.opened', '{"marker": "a"}'::jsonb),
             (${b.tenantId}::uuid, 'exception.opened', '{"marker": "b"}'::jsonb)`;

    await waitFor(
      () => (a.deliveries().length > 0 && b.deliveries().length > 0 ? true : undefined),
      'a delivery to each tenant',
    );
    await settle();

    expect(a.deliveries().map((d) => d.event.data.marker)).toEqual(['a']);
    expect(b.deliveries().map((d) => d.event.data.marker)).toEqual(['b']);
  });

  it('lists endpoints without their secrets', async () => {
    const s = await tenantWithEndpoint();
    const res = await request(t.app.getHttpServer())
      .get('/v1/webhook-endpoints')
      .set('Authorization', s.auth);

    expect(res.body.items).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain('whsec_');
  });
});
