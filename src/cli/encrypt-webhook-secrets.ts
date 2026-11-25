import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { loadConfig } from '../core/config.js';
import { sealLegacySecrets } from '../webhooks/legacy-secrets.js';
import { SecretBox } from '../webhooks/secret-box.js';

// Usage: node dist/cli/encrypt-webhook-secrets.js   (as the table owner, e.g. in the worker container)
// Encrypts webhook secrets stored in plain text before encryption at rest. Safe to run again.
const config = loadConfig();
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: config.DATABASE_URL }) });
try {
  const sealed = await sealLegacySecrets(prisma, new SecretBox(config.WEBHOOK_SECRET_KEY));
  console.log(JSON.stringify({ sealed }));
} finally {
  await prisma.$disconnect();
}
