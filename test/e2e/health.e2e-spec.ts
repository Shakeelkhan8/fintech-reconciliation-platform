import request from 'supertest';
import { startApp, type TestApp } from './harness.js';

let t: TestApp;
beforeAll(async () => {
  t = await startApp({ workers: false });
});
afterAll(async () => {
  await t?.close();
});
afterEach(() => vi.restoreAllMocks());

describe('health', () => {
  it('answers live and ready without an API key', async () => {
    const http = request(t.app.getHttpServer());
    expect((await http.get('/health/live')).body).toEqual({ status: 'ok' });
    const ready = await request(t.app.getHttpServer()).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ok' });
  });

  it('is not ready when the database hangs, within the check timeout', async () => {
    const { PrismaService } = await import('../../src/core/prisma.service.js');
    const db = t.app.get(PrismaService);
    vi.spyOn(db, '$queryRaw').mockReturnValue(new Promise(() => {}) as never);

    const started = Date.now();
    const res = await request(t.app.getHttpServer()).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.error.message).toBe('not ready: database');
    expect(Date.now() - started).toBeLessThan(4_000);
  });
});
