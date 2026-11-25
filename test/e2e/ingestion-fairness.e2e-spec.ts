import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { INGESTION_QUEUE } from '../../src/ingestion/ingestion.queue.js';
import { IngestionRunner } from '../../src/ingestion/ingestion.runner.js';
import { courierA, createTenant, startApp, upload, waitForStatus, type TestApp } from './harness.js';

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
});
afterAll(async () => {
  await t?.close();
});
afterEach(() => vi.restoreAllMocks());

const statement = (tag: string) =>
  courierA([`CPR-${tag},TRK-${tag},ORD-${tag},100,10,0,90,01/11/2026,02/11/2026`], tag);

describe('ingestion fairness', () => {
  it("a tenant's single file does not wait behind another tenant's backlog", async () => {
    const queue = t.worker.get<Queue>(getQueueToken(INGESTION_QUEUE));
    const runner = t.worker.get(IngestionRunner);
    const run = runner.run.bind(runner);
    const started: string[] = [];
    vi.spyOn(runner, 'run').mockImplementation(async (fileId) => {
      started.push(fileId);
      return run(fileId);
    });

    const noisy = await createTenant(t.prisma, 'noisy');
    const quiet = await createTenant(t.prisma, 'quiet');
    await queue.pause(); // let the backlog build up, as under real load
    const backlog: string[] = [];
    try {
      for (let i = 0; i < 6; i++) {
        const res = await upload(t.app, noisy.auth, statement(`A${i}`));
        expect(res.status).toBe(202);
        backlog.push(res.body.id);
      }
      const late = await upload(t.app, quiet.auth, statement('B0'));
      expect(late.status).toBe(202);
      backlog.push(late.body.id);
    } finally {
      await queue.resume();
    }
    const quietFile = backlog.at(-1)!;
    await waitForStatus(t.app, quiet.auth, quietFile);
    for (const id of backlog.slice(0, -1)) await waitForStatus(t.app, noisy.auth, id);

    // First in, first out it would start 7th. With priority by backlog it ties with the noisy
    // tenant's first file, so it is among the first two (two workers).
    expect(started.indexOf(quietFile)).toBeLessThanOrEqual(1);
  });
});
