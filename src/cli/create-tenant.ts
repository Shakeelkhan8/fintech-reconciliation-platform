import { randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { loadConfig } from '../core/config.js';
import { sha256 } from '../core/hash.js';

// Usage: node dist/cli/create-tenant.js "<name>" [currency]
// Prints the API key once; only its sha256 is stored.
const [name, currency = 'PKR'] = process.argv.slice(2);
if (!name || !/^[A-Z]{3}$/.test(currency)) {
  console.error('usage: create-tenant "<name>" [ISO currency, default PKR]');
  process.exit(1);
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: loadConfig().DATABASE_URL }) });
const apiKey = `rk_${randomBytes(32).toString('base64url')}`;
try {
  const tenant = await prisma.tenant.create({
    data: { name, currency, apiKeys: { create: { keySha256: sha256(apiKey) } } },
  });
  console.log(JSON.stringify({ tenantId: tenant.id, apiKey }));
} finally {
  await prisma.$disconnect();
}
