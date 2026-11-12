import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../generated/prisma/client.js';
import { APP_CONFIG, type AppConfig } from './config.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super({ adapter: new PrismaPg({ connectionString: config.DATABASE_URL }) });
  }

  /**
   * Every API query runs in here. Row-level security limits the transaction to this tenant's
   * rows; the setting is transaction-local, so it never carries over to the next user of the
   * pooled connection.
   */
  forTenant<T>(
    tenantId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options: { timeout?: number } = {},
  ): Promise<T> {
    return this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return fn(tx);
    }, options);
  }

  /** A superuser or table owner skips row-level security without any error, so check at startup. */
  async assertRowLevelSecurityApplies(): Promise<void> {
    const [role] = await this.$queryRaw<{ name: string; bypasses: boolean }[]>`
      SELECT r.rolname AS name,
             r.rolsuper OR r.rolbypassrls OR EXISTS (
               SELECT 1 FROM pg_class c WHERE c.relrowsecurity AND pg_has_role(c.relowner, 'USAGE')
             ) AS bypasses
      FROM pg_roles r WHERE r.rolname = current_user`;
    if (role.bypasses) {
      throw new Error(
        `database role "${role.name}" bypasses row-level security; the API must connect as recon_api`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
