import { Module } from '@nestjs/common';
import { WebhookEndpointsController } from './webhook-endpoints.controller.js';
import { WebhooksProcessor } from './webhooks.processor.js';
import { webhooksQueue } from './webhooks.queue.js';

@Module({ controllers: [WebhookEndpointsController] })
export class WebhooksApiModule {}

@Module({
  imports: [webhooksQueue()],
  providers: [WebhooksProcessor],
})
export class WebhooksWorkerModule {}
