import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Queue } from 'bullmq';
import request from 'supertest';
import { inject } from 'vitest';
import { redisConnection } from '../../src/core/config.js';
import { newSecret, sign } from '../../src/webhooks/delivery.js';
import { sealLegacySecrets } from '../../src/webhooks/legacy-secrets.js';
import { endpointSecretContext, SecretBox } from '../../src/webhooks/secret-box.js';
import { api, createTenant, seedExternal, startApp, WEBHOOK_SECRET_KEY, type TestApp } from './harness.js';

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

describe('webhook secrets at rest', () => {
  const box = new SecretBox(WEBHOOK_SECRET_KEY);

  it('stores only a value sealed for that endpoint, never the secret itself', async () => {
    const s = await tenantWithEndpoint();
    const row = await t.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: s.endpoint.id } });

    expect(row.secretEncrypted).not.toContain(s.endpoint.secret.replace(/^whsec_/, ''));
    expect(SecretBox.isSealed(row.secretEncrypted)).toBe(true);
    expect(box.open(row.secretEncrypted, endpointSecretContext(s.tenantId, s.endpoint.id))).toBe(
      s.endpoint.secret,
    );
  });

  it('the database refuses a plain secret', async () => {
    const { tenantId } = await createTenant(t.prisma);
    await expect(
      t.prisma.webhookEndpoint.create({
        data: { tenantId, url: 'https://example.com/hook', secretEncrypted: newSecret(), eventTypes: [] },
      }),
    ).rejects.toThrow(/webhook_endpoints_secret_sealed/);
  });

  it('a sealed value copied onto another endpoint signs nothing: the delivery fails for good', async () => {
    const a = await tenantWithEndpoint();
    const b = await tenantWithEndpoint();
    const stolen = await t.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: a.endpoint.id } });
    await t.prisma.webhookEndpoint.update({
      where: { id: b.endpoint.id },
      data: { secretEncrypted: stolen.secretEncrypted },
    });
    const [{ event_id }] = await t.prisma.$queryRaw<{ event_id: string }[]>`
      INSERT INTO outbox_events (tenant_id, type, payload)
      VALUES (${b.tenantId}::uuid, 'exception.opened', '{"marker": "b"}'::jsonb)
      RETURNING event_id::text`;

    const queue = new Queue('webhooks', { connection: redisConnection(inject('redisUrl')) });
    try {
      const failed = await waitForAsync(async () => {
        const job = await queue.getJob(`deliver-${event_id}-${b.endpoint.id}`);
        return job && (await job.isFailed()) ? job : undefined;
      }, 'the delivery to fail');
      expect(failed.failedReason).toMatch(/secret cannot be decrypted/);
      expect(failed.attemptsMade).toBe(1); // not retried
    } finally {
      await queue.close();
    }
    expect(b.deliveries()).toHaveLength(0);
  });

  it('encrypts secrets stored before encryption at rest, once', async () => {
    const { tenantId } = await createTenant(t.prisma);
    const plain = [newSecret(), newSecret()];
    const rollback = new Error('rollback');
    // Inside one transaction that is rolled back: plain rows need the guard dropped first.
    await expect(
      t.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`ALTER TABLE webhook_endpoints DROP CONSTRAINT webhook_endpoints_secret_sealed`;
        const ids = [];
        for (const secret of plain) {
          const row = await tx.webhookEndpoint.create({
            data: { tenantId, url: 'https://example.com/hook', secretEncrypted: secret, eventTypes: [] },
          });
          ids.push(row.id);
        }

        expect(await sealLegacySecrets(tx, box)).toBe(2);
        expect(await sealLegacySecrets(tx, box)).toBe(0);
        for (const [i, id] of ids.entries()) {
          const row = await tx.webhookEndpoint.findUniqueOrThrow({ where: { id } });
          expect(box.open(row.secretEncrypted, endpointSecretContext(tenantId, id))).toBe(plain[i]);
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});

async function waitForAsync<T>(
  check: () => Promise<T | undefined>,
  what: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
