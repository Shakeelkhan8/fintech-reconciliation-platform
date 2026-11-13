import type { ExecutionContext } from '@nestjs/common';
import { ApiKeyGuard } from '../../src/auth/api-key.guard.js';
import { logContext, type LogContext } from '../../src/core/logging.js';
import type { PrismaService } from '../../src/core/prisma.service.js';

const KEY = `Bearer rk_${'a'.repeat(40)}`;

function guardFinding(row: object | undefined) {
  const prisma = { $queryRaw: async () => (row ? [row] : []) } as unknown as PrismaService;
  return new ApiKeyGuard(prisma);
}

const httpContext = (req: object) =>
  ({ switchToHttp: () => ({ getRequest: () => req }) }) as unknown as ExecutionContext;

describe('ApiKeyGuard', () => {
  it("puts the key's tenant on the request and in the log context", async () => {
    const guard = guardFinding({ api_key_id: 'k1', tenant_id: 't1', currency: 'PKR' });
    const req: { headers: object; tenant?: object } = { headers: { authorization: KEY } };
    const log: LogContext = { request_id: 'r1' };

    await logContext.run(log, () => guard.canActivate(httpContext(req)));

    expect(req.tenant).toEqual({ id: 't1', currency: 'PKR', apiKeyId: 'k1' });
    expect(log).toEqual({ request_id: 'r1', tenant_id: 't1' });
  });

  it('rejects an unknown key without touching the log context', async () => {
    const log: LogContext = { request_id: 'r1' };
    await expect(
      logContext.run(log, () =>
        guardFinding(undefined).canActivate(httpContext({ headers: { authorization: KEY } })),
      ),
    ).rejects.toThrow('Unauthorized');
    expect(log).toEqual({ request_id: 'r1' });
  });
});
