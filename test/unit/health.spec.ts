import { ServiceUnavailableException } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { HealthController } from '../../src/core/health.js';
import type { PrismaService } from '../../src/core/prisma.service.js';

/** The controller with a database and a Redis that answer, fail or hang as told. */
function controller(db: () => Promise<unknown>, redis: () => Promise<unknown>) {
  const prisma = { $queryRaw: () => db() } as unknown as PrismaService;
  const queue = {
    getBackend: () => ({ client: Promise.resolve({ runCommand: () => redis() }) }),
  } as unknown as Queue;
  return new HealthController(prisma, queue);
}
const ok = () => Promise.resolve('PONG');
const down = () => Promise.reject(new Error('connection refused'));
const hang = () => new Promise(() => {});

describe('HealthController.ready', () => {
  it('is ready when both answer', async () => {
    await expect(controller(ok, ok).ready()).resolves.toEqual({ status: 'ok' });
  });

  it.each([
    ['redis is down', ok, down, 'not ready: redis'],
    ['the database is down', down, ok, 'not ready: database'],
    ['both are down', down, down, 'not ready: database, redis'],
  ])('is not ready when %s, and names it', async (_name, db, redis, message) => {
    const error = await controller(db, redis)
      .ready()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as Error).message).toBe(message);
  });

  it('gives up on a check that hangs, after 2 s', async () => {
    vi.useFakeTimers();
    try {
      const result = controller(ok, hang)
        .ready()
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(((await result) as Error).message).toBe('not ready: redis');
    } finally {
      vi.useRealTimers();
    }
  });
});
