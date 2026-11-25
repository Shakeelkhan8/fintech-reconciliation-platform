import { Module, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { inject } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { APP_CONFIG, loadConfig } from '../../src/core/config.js';
import { CoreModule } from '../../src/core/core.module.js';
import { configureHttp } from '../../src/core/http.js';
import { sha256 } from '../../src/core/hash.js';
import { PrismaService } from '../../src/core/prisma.service.js';
import { IngestionApiModule, IngestionWorkerModule } from '../../src/ingestion/ingestion.module.js';
import { IngestionRunner } from '../../src/ingestion/ingestion.runner.js';
import { DeskApiModule, DeskRunnerModule, DeskWorkerModule } from '../../src/desk/desk.module.js';
import { DESK_MODEL } from '../../src/desk/desk.queue.js';
import type { DeskModel } from '../../src/desk/llm.js';
import { ProposalMaker } from '../../src/desk/proposal-maker.js';
import { ExceptionsApiModule } from '../../src/exceptions/exceptions.module.js';
import { ExpectedPaymentsApiModule } from '../../src/expected-payments/expected-payments.module.js';
import { LedgerApiModule } from '../../src/ledger/ledger.module.js';
import { MatchWriterModule } from '../../src/matching/match-writer.js';
import { WebhooksApiModule, WebhooksWorkerModule } from '../../src/webhooks/webhooks.module.js';
import { HealthModule } from '../../src/core/health.js';
import { MatchRunner } from '../../src/matching/match.runner.js';
import { MatchingWorkerModule, MatchReversalApiModule } from '../../src/matching/matching.module.js';

/** The matcher without its queue consumer, so a test decides exactly when it runs. */
@Module({
  imports: [MatchWriterModule],
  providers: [MatchRunner, IngestionRunner],
  exports: [MatchRunner, IngestionRunner],
})
class RunnersOnlyModule {}

export const MAX_UPLOAD_BYTES = 64 * 1024;

/** One key per test run; tests seal seeded endpoint secrets with it. */
export const WEBHOOK_SECRET_KEY = randomBytes(32).toString('base64');

/**
 * The API and the worker side (queue consumers, or just the runners) in one process, against
 * the Testcontainers Postgres and Redis. Like in production, the API connects as recon_api and
 * the worker side as the table owner. Without workers, jobs are enqueued but never consumed.
 */
export async function startApp({
  workers = true,
  deskModel = null,
}: { workers?: boolean; deskModel?: DeskModel | null } = {}) {
  const uploadDir = await mkdtemp(join(tmpdir(), 'recon-uploads-'));
  Object.assign(process.env, {
    DATABASE_URL: inject('apiDatabaseUrl'),
    REDIS_URL: inject('redisUrl'),
    UPLOAD_DIR: uploadDir,
    MAX_UPLOAD_BYTES: String(MAX_UPLOAD_BYTES),
    WEBHOOK_ALLOW_PRIVATE_URLS: 'true', // the test receiver listens on localhost
    WEBHOOK_SECRET_KEY,
  });

  const apiRef = await Test.createTestingModule({
    imports: [
      CoreModule,
      IngestionApiModule,
      ExpectedPaymentsApiModule,
      LedgerApiModule,
      ExceptionsApiModule,
      DeskApiModule,
      MatchReversalApiModule,
      WebhooksApiModule,
      HealthModule,
    ],
  }).compile();
  const app = apiRef.createNestApplication<NestExpressApplication>({ logger: ['error', 'warn'] });
  configureHttp(app);
  await app.get(PrismaService).assertRowLevelSecurityApplies();
  await app.init();

  const workerRef = await Test.createTestingModule({
    imports: [
      CoreModule,
      ...(workers
        ? [IngestionWorkerModule, MatchingWorkerModule, WebhooksWorkerModule, DeskWorkerModule]
        : [RunnersOnlyModule, DeskRunnerModule]),
    ],
  })
    .overrideProvider(APP_CONFIG)
    .useValue(loadConfig({ ...process.env, DATABASE_URL: inject('databaseUrl') }))
    .overrideProvider(DESK_MODEL)
    .useValue(deskModel)
    .compile();
  workerRef.useLogger(['error', 'warn']);
  await workerRef.init();

  return {
    app,
    uploadDir,
    /** The matcher side; spy on its services, not the API's copies. */
    worker: workerRef,
    /** Table owner: bypasses row-level security, for test setup and assertions. */
    prisma: workerRef.get(PrismaService),
    runner: workerRef.get(IngestionRunner),
    matcher: workerRef.get(MatchRunner),
    desk: workerRef.get(ProposalMaker),
    close: async () => {
      await workerRef.close();
      await app.close();
      await rm(uploadDir, { recursive: true, force: true });
    },
  };
}

export type TestApp = Awaited<ReturnType<typeof startApp>>;

export async function createTenant(prisma: PrismaService, name = 'Tenant') {
  const apiKey = `rk_${randomBytes(32).toString('base64url')}`;
  const tenant = await prisma.tenant.create({
    data: { name, currency: 'PKR', apiKeys: { create: { keySha256: sha256(apiKey) } } },
  });
  return { tenantId: tenant.id, apiKey, auth: `Bearer ${apiKey}` };
}

export function upload(
  app: INestApplication,
  auth: string,
  content: string | Buffer,
  source = 'courier_a',
  filename = 'remittance.csv',
) {
  return request(app.getHttpServer())
    .post('/v1/ingestions')
    .set('Authorization', auth)
    .field('source', source)
    .attach('file', Buffer.from(content), filename);
}

/** Polls until the worker leaves received/parsing; fails loudly on timeout. */
export async function waitForStatus(app: INestApplication, auth: string, id: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await request(app.getHttpServer()).get(`/v1/ingestions/${id}`).set('Authorization', auth);
    if (res.status !== 200) throw new Error(`GET ingestion ${id} -> ${res.status}`);
    if (res.body.status === 'parsed' || res.body.status === 'failed') return res.body;
    if (Date.now() > deadline)
      throw new Error(`ingestion ${id} still ${res.body.status} after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export const HEADER =
  'CPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On';

/** courier_a CSV with the two title lines; `title` varies the bytes without changing rows. */
export function courierA(lines: string[], title = 'Courier A statement'): string {
  return [title, 'Merchant: Demo', HEADER, ...lines].join('\n') + '\n';
}

export function api(app: INestApplication, auth: string) {
  const http = () => request(app.getHttpServer());
  return {
    expected: (items: object[]) =>
      http().post('/v1/expected-payments').set('Authorization', auth).send({ items }),
    balance: (code: string) =>
      http()
        .get(`/v1/ledger/accounts/${encodeURIComponent(code)}/balance`)
        .set('Authorization', auth),
    exceptions: (query = '') => http().get(`/v1/exceptions${query}`).set('Authorization', auth),
  };
}

export interface ExternalSeed {
  reference: string | null;
  gross: bigint;
  fee?: bigint;
  valueDate?: string;
  currency?: string;
  ageHours?: number;
  counterparty?: string;
}

/** Inserts external rows straight into the DB, bypassing file parsing. Returns their ids. */
export async function seedExternal(prisma: PrismaService, tenantId: string, rows: ExternalSeed[]) {
  const file = await prisma.ingestionFile.create({
    data: {
      tenantId,
      source: 'courier_a',
      fileSha256: sha256(randomBytes(16)),
      originalFilename: 'seed.csv',
      sizeBytes: 1,
      status: 'parsed',
    },
  });
  const ids: string[] = [];
  for (const r of rows) {
    const fee = r.fee ?? 0n;
    const [row] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO external_transactions (tenant_id, file_id, source, natural_key, row_sha256, reference, counterparty,
        gross_minor, fee_minor, net_minor, currency, value_date, raw, created_at)
      VALUES (${tenantId}::uuid, ${file.id}::uuid, 'courier_a', ${randomBytes(8).toString('hex')},
        ${sha256(randomBytes(8))}, ${r.reference}, ${r.counterparty ?? 'courier_a'},
        ${r.gross.toString()}::bigint, ${fee.toString()}::bigint, ${(r.gross - fee).toString()}::bigint,
        ${r.currency ?? 'PKR'}, ${r.valueDate ?? '2026-11-12'}::date, '{}'::jsonb,
        now() - make_interval(hours => ${r.ageHours ?? 0}::int))
      RETURNING id`;
    ids.push(row.id);
  }
  return ids;
}
