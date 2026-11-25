import type { Prisma } from '../generated/prisma/client.js';
import { endpointSecretContext, SecretBox } from './secret-box.js';

/**
 * Encrypts secrets stored before encryption at rest. Safe to run again or concurrently: a row is
 * updated only while it still holds the plain value that was read.
 */
export async function sealLegacySecrets(db: Prisma.TransactionClient, box: SecretBox): Promise<number> {
  const rows = await db.$queryRaw<{ id: string; tenant_id: string; secret_encrypted: string }[]>`
    SELECT id, tenant_id, secret_encrypted FROM webhook_endpoints`;
  let sealed = 0;
  for (const row of rows.filter((r) => !SecretBox.isSealed(r.secret_encrypted))) {
    sealed += await db.$executeRaw`
      UPDATE webhook_endpoints
      SET secret_encrypted = ${box.seal(row.secret_encrypted, endpointSecretContext(row.tenant_id, row.id))}
      WHERE id = ${row.id}::uuid AND secret_encrypted = ${row.secret_encrypted}`;
  }
  return sealed;
}
