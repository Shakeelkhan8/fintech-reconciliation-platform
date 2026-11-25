import { Controller, Get, HttpCode, Module, ServiceUnavailableException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { INGESTION_QUEUE, ingestionQueue } from '../ingestion/ingestion.queue.js';
import { PrismaService } from './prisma.service.js';

const CHECK_TIMEOUT_MS = 2_000;

function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${what} did not answer in ${CHECK_TIMEOUT_MS} ms`)),
        CHECK_TIMEOUT_MS,
      ),
    ),
  ]);
}

/**
 * No API key: load balancers and Compose call these. Live means the process answers; ready
 * means it can serve requests: the database (as the API's own role) and Redis both answer.
 */
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(INGESTION_QUEUE) private readonly queue: Queue,
  ) {}

  @Get('live')
  @HttpCode(200)
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @HttpCode(200)
  async ready() {
    const checks = {
      database: withTimeout(this.prisma.$queryRaw`SELECT 1`, 'database'),
      redis: withTimeout(
        this.queue.getBackend().client.then((c) => c.runCommand('ping', [])),
        'redis',
      ),
    };
    const results = await Promise.allSettled(Object.values(checks));
    const failed = Object.keys(checks).filter((_, i) => results[i].status === 'rejected');
    if (failed.length > 0) throw new ServiceUnavailableException(`not ready: ${failed.join(', ')}`);
    return { status: 'ok' };
  }
}

@Module({
  imports: [ingestionQueue()],
  controllers: [HealthController],
})
export class HealthModule {}
