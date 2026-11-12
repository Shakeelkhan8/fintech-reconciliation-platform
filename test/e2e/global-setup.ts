import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import { PrismaPg } from '@prisma/adapter-pg';
import { execFileSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';
import { PrismaClient } from '../../src/generated/prisma/client.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Table owner (superuser here): the worker side and test setup. */
    databaseUrl: string;
    /** recon_api: what the API connects as, so row-level security applies. */
    apiDatabaseUrl: string;
    redisUrl: string;
  }
}

/** One Postgres and one Redis for the run; the real migrations are applied, not a schema push. */
export default async function setup(project: TestProject) {
  const [pg, redis] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine').start(),
    new RedisContainer('redis:7.4-alpine')
      .withCommand(['redis-server', '--maxmemory-policy', 'noeviction'])
      .start(),
  ]);
  const databaseUrl = pg.getConnectionUri();

  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  // The migration creates recon_api without a login, as in production; give it one here.
  const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  await admin.$executeRawUnsafe(`ALTER ROLE recon_api LOGIN PASSWORD 'recon_api'`);
  await admin.$disconnect();
  const apiDatabaseUrl = new URL(databaseUrl);
  apiDatabaseUrl.username = 'recon_api';
  apiDatabaseUrl.password = 'recon_api';

  project.provide('databaseUrl', databaseUrl);
  project.provide('apiDatabaseUrl', apiDatabaseUrl.toString());
  project.provide('redisUrl', redis.getConnectionUrl());

  return async () => {
    await Promise.all([redis.stop(), pg.stop()]);
  };
}
