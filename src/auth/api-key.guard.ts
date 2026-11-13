import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { logContext } from '../core/logging.js';
import { PrismaService } from '../core/prisma.service.js';
import { sha256 } from '../core/hash.js';

export interface TenantContext {
  id: string;
  currency: string;
  /** The key that made this request; recorded in the audit trail. */
  apiKeyId: string;
}

type TenantRequest = Request & { tenant?: TenantContext };

const BEARER = /^Bearer ([A-Za-z0-9_-]{20,200})$/;

// The tenant comes from the API key only, never from the request. Guards run before the
// upload interceptor, so an unauthenticated upload never touches the disk.
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<TenantRequest>();
    const match = BEARER.exec(req.headers.authorization ?? '');
    if (!match) throw new UnauthorizedException();

    // A database function, because the API's role cannot read api_keys before it knows the tenant.
    const [key] = await this.prisma.$queryRaw<{ api_key_id: string; tenant_id: string; currency: string }[]>`
      SELECT api_key_id, tenant_id, currency FROM api_key_lookup(${sha256(match[1])})`;
    if (!key) throw new UnauthorizedException();

    req.tenant = { id: key.tenant_id, currency: key.currency, apiKeyId: key.api_key_id };
    const log = logContext.getStore();
    if (log) log.tenant_id = key.tenant_id;
    return true;
  }
}

export const CurrentTenant = createParamDecorator((_: unknown, ctx: ExecutionContext): TenantContext => {
  const tenant = ctx.switchToHttp().getRequest<TenantRequest>().tenant;
  if (!tenant) throw new UnauthorizedException();
  return tenant;
});
