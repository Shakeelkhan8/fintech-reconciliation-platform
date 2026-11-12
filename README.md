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

## Release

CI runs on every push to `main` and on every pull request. To release:

1. Bump `version` in `package.json`, commit, push to `main` and wait for CI to pass.
2. Push a signed tag:

   ```bash
   git tag -s vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z
   ```

The release workflow then:

1. checks that the tagged commit already passed CI on `main`;
2. checks that the tag matches `package.json`;
3. pushes `ghcr.io/shakeelkhan8/fintech-reconciliation-platform:X.Y.Z` (private);
4. creates a GitHub release. `0.x` versions are marked as pre-releases.

Deployment to a server is not automated yet. It comes with the VPS in Phase 2.
