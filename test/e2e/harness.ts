import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { inject } from 'vitest';
import { CoreModule } from '../../src/core/core.module.js';
import { sha256 } from '../../src/core/hash.js';
import { PrismaService } from '../../src/core/prisma.service.js';
import { IngestionApiModule, IngestionWorkerModule } from '../../src/ingestion/ingestion.module.js';
import { IngestionRunner } from '../../src/ingestion/ingestion.runner.js';

export const MAX_UPLOAD_BYTES = 64 * 1024;

/** API and worker in one process, against the Testcontainers Postgres and Redis. */
export async function startApp() {
  const uploadDir = await mkdtemp(join(tmpdir(), 'recon-uploads-'));
  Object.assign(process.env, {
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    UPLOAD_DIR: uploadDir,
    MAX_UPLOAD_BYTES: String(MAX_UPLOAD_BYTES),
  });

  const moduleRef = await Test.createTestingModule({
    imports: [CoreModule, IngestionApiModule, IngestionWorkerModule],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: ['error', 'warn'] });
  await app.init();

  return {
    app,
    uploadDir,
    prisma: app.get(PrismaService),
    runner: app.get(IngestionRunner),
    close: async () => {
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

export function upload(app: INestApplication, auth: string, csv: string | Buffer, source = 'courier_a') {
  return request(app.getHttpServer())
    .post('/v1/ingestions')
    .set('Authorization', auth)
    .field('source', source)
    .attach('file', Buffer.from(csv), 'remittance.csv');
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
