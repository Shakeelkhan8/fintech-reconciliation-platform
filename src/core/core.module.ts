import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { BullMQOtel } from 'bullmq-otel';
import { APP_CONFIG, loadConfig, redisConnection } from './config.js';
import { PrismaService } from './prisma.service.js';
import { stopTracing } from './tracing.js';

@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      // Shared by every queue and worker: a job carries the trace it was added in, so the
      // worker's spans join the request's trace. Without a tracer provider this does nothing.
      useFactory: () => ({
        connection: redisConnection(loadConfig().REDIS_URL),
        telemetry: new BullMQOtel({ tracerName: 'bullmq' }),
      }),
    }),
  ],
  providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig() }, PrismaService],
  exports: [APP_CONFIG, PrismaService],
})
export class CoreModule implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await stopTracing();
  }
}
