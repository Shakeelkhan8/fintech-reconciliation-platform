import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { isIP } from 'node:net';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { APP_CONFIG, type AppConfig } from '../core/config.js';
import { PrismaService } from '../core/prisma.service.js';
import { isPrivateAddress, newSecret } from './delivery.js';
import { EVENT_TYPES } from './outbox.js';

const createBody = z.object({
  url: z.url().max(2048),
  event_types: z.array(z.enum(EVENT_TYPES)).max(EVENT_TYPES.length).default([]),
});

@Controller('v1/webhook-endpoints')
@UseGuards(ApiKeyGuard)
export class WebhookEndpointsController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The secret is returned only here; deliveries are signed with it. */
  @Post()
  async create(@CurrentTenant() tenant: TenantContext, @Body() raw: unknown) {
    const parsed = createBody.safeParse(raw);
    if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
    const url = new URL(parsed.data.url);

    const allowPrivate = this.config.WEBHOOK_ALLOW_PRIVATE_URLS;
    if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) {
      throw new BadRequestException('webhook url must use https');
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && (host === 'localhost' || (isIP(host) && isPrivateAddress(host)))) {
      throw new BadRequestException('webhook url must be a public address');
    }

    const endpoint = await this.prisma.forTenant(tenant.id, (tx) =>
      tx.webhookEndpoint.create({
        data: {
          tenantId: tenant.id,
          url: url.toString(),
          secret: newSecret(),
          eventTypes: [...new Set(parsed.data.event_types)],
        },
      }),
    );
    return { id: endpoint.id, url: endpoint.url, event_types: endpoint.eventTypes, secret: endpoint.secret };
  }

  @Get()
  async list(@CurrentTenant() tenant: TenantContext) {
    const endpoints = await this.prisma.forTenant(tenant.id, (tx) =>
      tx.webhookEndpoint.findMany({
        where: { tenantId: tenant.id, active: true },
        orderBy: { createdAt: 'asc' },
        select: { id: true, url: true, eventTypes: true, createdAt: true },
      }),
    );
    return { items: endpoints };
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentTenant() tenant: TenantContext, @Param('id') id: string) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const { count } = await this.prisma.forTenant(tenant.id, (tx) =>
      tx.webhookEndpoint.updateMany({
        where: { id, tenantId: tenant.id, active: true },
        data: { active: false },
      }),
    );
    if (count === 0) throw new NotFoundException();
  }
}
