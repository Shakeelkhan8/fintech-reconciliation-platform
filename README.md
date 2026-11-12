# fintech-reconciliation-platform

Settlement reconciliation for marketplaces and logistics platforms, starting with courier cash-on-delivery (COD).
It ingests courier and payment-processor settlement files idempotently, matches them against expected payments,
and posts every match to an append-only double-entry ledger.

**Status: milestone 1 (walking skeleton).** Implemented so far:

- Upload of `courier_a` CSV files.
- Idempotent ingestion, at the file level and the row level.
- A ledger schema whose zero-sum and append-only rules are enforced by Postgres.

Matching, the exceptions API and the other formats are not built yet.

All input formats are **synthetic**, invented for this project.

## Run it

```bash
docker compose up -d --build
docker compose exec api node dist/cli/create-tenant.js "Demo Merchant" PKR   # prints an API key once
curl -H "Authorization: Bearer <key>" -F source=courier_a \
     -F file=@fixtures/formats/courier_a/sample.csv http://localhost:3000/v1/ingestions
curl -H "Authorization: Bearer <key>" http://localhost:3000/v1/ingestions/<id>
```

## Develop

Requires Node 24 and Docker.

```bash
npm ci && npx prisma generate
docker compose up -d postgres redis && cp .env.example .env && npx prisma migrate deploy
npm test            # unit
npm run test:e2e    # real Postgres + Redis via Testcontainers
npm run db:drift    # migrations vs schema.prisma (needs SHADOW_DATABASE_URL)
```

**Pin Prisma 7.** npm's `latest` tag for `prisma` points at an 8.0 release candidate.
