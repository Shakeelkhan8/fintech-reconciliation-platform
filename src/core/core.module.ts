import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { APP_CONFIG, loadConfig, redisConnection } from './config.js';
import { PrismaService } from './prisma.service.js';

@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      useFactory: () => ({ connection: redisConnection(loadConfig().REDIS_URL) }),
    }),
  ],
  providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig() }, PrismaService],
  exports: [APP_CONFIG, PrismaService],
})
export class CoreModule {}
