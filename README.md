# Settlement Reconciliation Engine

[![CI](https://github.com/Shakeelkhan8/fintech-reconciliation-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/Shakeelkhan8/fintech-reconciliation-platform/actions/workflows/ci.yml)
[![License: FSL-1.1-ALv2](https://img.shields.io/badge/license-FSL--1.1--ALv2-blue)](LICENSE.md)

Couriers and payment providers send settlement files that rarely line up with what a business expected to be paid. References are missing or mistyped, one payment covers two orders, a returned parcel shows up as a charge. Someone ends up matching it all by hand in a spreadsheet.

This engine takes those files, matches each line against the expected payments, and posts every match to a double-entry ledger. Anything it isn't sure about goes to a review queue instead of being guessed. It starts with cash-on-delivery for marketplaces and logistics platforms.

## Why it's built this way

- **It never guesses.** A line is matched only when the evidence points to exactly one order. Everything else becomes an exception a person can see, assign and resolve, with an audit trail.
- **Money history is never edited.** The ledger is append-only and zero-sum, enforced by Postgres itself. A wrong match is undone with a reversal entry, not an update.
- **Retries are safe.** Uploading the same file twice changes nothing. Webhooks are written in the same transaction as the change they describe, then delivered at least once and signed.
- **One tenant can't see another's data,** even if a query forgets its filter: Postgres row-level security sits under the application's own checks.
- **An LLM can help, but can't act alone.** For exceptions, a model (any OpenAI-compatible one) proposes one action from a fixed list. A person accepts it, and the model has a daily budget.

## How it fits together

```mermaid
flowchart LR
    A[Settlement file upload] --> B[API]
    B --> Q[(Job queue)]
    Q --> W[Worker: parse and match]
    W --> L[(Postgres: ledger, exceptions, outbox)]
    W -->|not sure| X[Exception queue]
    X --> D[Desk: rules or LLM proposal]
    D --> P[Person accepts or rejects]
    P --> L
    L --> O[Outbox relay] --> H[Signed webhooks]
```

NestJS, TypeScript, PostgreSQL with Prisma, BullMQ on Redis, OpenTelemetry, Docker Compose.

## Results

On a seeded test set of 400 settlement lines with 12 kinds of injected faults:

- **0 wrong matches.** Half the lines were matched automatically; the rest went to the exception queue.
- **0 harmful actions** from the rules-only desk, which resolved 101 of the 133 decidable exceptions.
- When one tenant uploaded a burst of large files, another tenant's worst wait dropped from **75 s to 10 s** after ingestion was prioritised by backlog.

All file formats are synthetic, made up for this project. How to reproduce these numbers is under [Evaluation](#evaluation).

<details>
<summary><b>Everything it does today</b></summary>

- Idempotent ingestion of three formats: `courier_a` (CSV), `courier_b` (xlsx) and `psp_x` (CSV, card settlements).
- Expected payments from the API or a CSV upload, all-or-nothing per request.
- A conservative matcher that never guesses:
  - Pass 1 matches on reference + amount.
  - Pass 2 matches on amount + date window, for lines without a reference, and only when exactly one candidate exists.
  - Pass 3 handles combined parcels (`ORD-1 / ORD-2`), matching only when the amounts add up exactly.
- Returned-parcel charges are posted automatically.
- A double-entry ledger whose zero-sum and append-only rules are enforced by Postgres.
- An exception queue (list, assign, resolve) with an append-only audit trail.
- Corrections without editing history: unmatching a line posts a mirror-image reversal to the
  ledger, reopens its orders and returns the line to the exception queue for a new decision.
- Signed outbound webhooks: `remittance.matched`, `remittance.unmatched`, `exception.opened`, `exception.resolved`.
  - Each event is written in the same transaction as the change it describes, so an event exists only if the change committed.
  - Delivery is at-least-once, with Standard Webhooks signatures and SSRF protection.
- Tenant isolation enforced twice: every query filters by tenant, and Postgres row-level security
  limits the API's database role to the current tenant's rows. A query that forgets its filter still
  cannot see another tenant's data, and the API refuses to start as a role that would bypass RLS.
- Exception desk: candidate retrieval (trigram reference similarity or the exact amount, ranked by
  strength of evidence), a rules-only desk, and an LLM desk that proposes one action from a closed
  list through structured outputs, from any model: OpenAI, Groq, or any OpenAI-compatible endpoint
  (Gemini, Ollama, OpenRouter) over the Responses or Chat Completions format. Every model answer is validated against what the resolve
  flow could execute; anything invalid becomes "needs a person". Proposals wait in a review queue;
  accepting one runs the normal resolve flow, audited under the reviewer's name. The worker uses the
  rules unless `DESK_PROVIDER` names a model, and falls back to them on provider errors or once the
  daily model budget (`DESK_DAILY_BUDGET_USD`) is spent. A model without a known price must be given
  one (`DESK_PRICE_PER_M`, zero for a free tier), or the app refuses to start.
- JSON logs: every line inside a request carries `request_id` and `tenant_id`, every line inside a job
  carries `job_id`, and both carry `trace_id` when the trace was recorded. Responses return `x-request-id`.
- OpenTelemetry tracing from the HTTP request through the queue to the worker: one trace covers an
  upload, its ingestion and matching jobs, every SQL statement, and the resulting webhook delivery.


</details>

## Limits

What this does not do yet, on purpose or for lack of time:

- **Synthetic inputs only.** The three file formats are invented; there are no real courier or PSP integrations.
- **One currency per tenant**, no FX.
- **Exact amounts only.** No tolerance band. A short remittance can be accepted as a write-off by a
  person; an overpayment cannot be handled yet. PSP refunds are rejected as unsupported rows.
- **Matches can be reversed, returned-parcel (RTO) charges cannot.**
- **Size limits:** uploads up to 20 MB; `courier_b` xlsx files are read in memory behind a zip-bomb guard
  (1,000 entries, 50 MB unzipped); expected payments up to 1,000 JSON items or 5,000 CSV rows per request.
- **Webhook secrets are encrypted under one app key** (`WEBHOOK_SECRET_KEY`); there is no key rotation
  yet, and losing the key means re-registering every endpoint.
- **Access control is API keys per tenant.** No user accounts, roles or rate limiting.
- **Row-level security covers the API only.** The worker connects as the table owner, because matching
  and the outbox relay work across tenants; there, isolation rests on the application's tenant filters.
- **Traces start only at requests.** Work started by timers (the matcher sweep, the outbox relay) is
  logged but not traced.
- **Not deployed yet.** It is deploy-ready for one VPS: `deploy/compose.prod.yml` (Caddy HTTPS, only
  80/443 published, nightly `pg_dump`), `deploy/RUNBOOK.md`, and `deploy/smoke-test.sh`, which runs that
  stack locally and checks HTTPS, an upload, and that a backup restores. `GET /health/live` and
  `/health/ready` (database and Redis) need no API key.

## Run it

```bash
docker compose up -d --build
docker compose exec worker node dist/cli/create-tenant.js "Demo Merchant" PKR   # prints an API key once
curl -H "Authorization: Bearer <key>" -F source=courier_a \
     -F file=@fixtures/formats/courier_a/sample.csv http://localhost:3000/v1/ingestions
curl -H "Authorization: Bearer <key>" http://localhost:3000/v1/ingestions/<id>
curl -H "Authorization: Bearer <key>" -H 'Content-Type: application/json' http://localhost:3000/v1/expected-payments      -d '{"items":[{"order_ref":"ORD-55821","counterparty":"courier_a","amount":"3450.00","currency":"PKR","expected_date":"2026-11-05"}]}'
curl -H "Authorization: Bearer <key>" -F file=@orders.csv http://localhost:3000/v1/expected-payments/csv   # order_ref,counterparty,amount,currency,expected_date
curl -H "Authorization: Bearer <key>" http://localhost:3000/v1/ledger/accounts/receivable:courier_a/balance
curl -H "Authorization: Bearer <key>" http://localhost:3000/v1/exceptions
curl -H "Authorization: Bearer <key>" http://localhost:3000/v1/desk/proposals            # the review queue
curl -H "Authorization: Bearer <key>" -H 'Content-Type: application/json' http://localhost:3000/v1/desk/proposals/<id>/accept      -d '{"actor":"ops@merchant"}'
curl -H "Authorization: Bearer <key>" -H 'Content-Type: application/json' http://localhost:3000/v1/remittance-lines/<line_id>/unmatch      -d '{"actor":"ops@merchant","reason":"matched to the wrong order"}'
```

The API connects as `recon_api`, which `docker/postgres-init` creates when the database volume is
first initialised. A volume created before that needs the login added once:

```bash
docker compose exec postgres psql -U recon -d recon -c "ALTER ROLE recon_api LOGIN PASSWORD 'recon_api'"
```

## Tracing

Off by default. To view traces locally in Jaeger:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile tracing up -d --build
```

Then open http://localhost:16686. Any OTLP/HTTP backend works through the standard `OTEL_EXPORTER_OTLP_*`
variables. A trace starts only at an incoming request. Timer-driven work (the outbox relay, the matcher
sweep, queue polling) is not traced on its own, so the volume follows API traffic. Spans record SQL text,
never parameter values. Worker failure logs include `trace=<id>`.

## Develop

Requires Node 24 and Docker.

```bash
npm ci && npx prisma generate
docker compose up -d postgres redis && cp .env.example .env && npx prisma migrate deploy
npm test            # unit
npm run test:e2e    # real Postgres + Redis via Testcontainers
npm run db:drift    # migrations vs schema.prisma (needs SHADOW_DATABASE_URL)
DATABASE_URL=postgresql://recon_api:recon_api@localhost:5432/recon npm run dev:api   # the API, as recon_api
npm run dev:worker  # the worker, as the table owner from .env
```

**Pin Prisma 7.** npm's `latest` tag for `prisma` points at an 8.0 release candidate.

## Evaluation

A seeded generator builds orders and remittance files with labelled faults. The e2e suite runs the real pipeline on them and fails on any wrong match. To regenerate the report in `eval/reports/rules-baseline.md`:

```bash
WRITE_EVAL_REPORT=1 npm run test:e2e -- test/e2e/eval.e2e-spec.ts
```

Results on seed 42, 400 lines (12 fault types, including messy and transposed references and amounts
shared by unrelated orders):

- Matcher: **0 wrong matches**; 50.0% matched automatically, 200 lines sent to exceptions
  (`eval/reports/rules-baseline.md`).
- Candidate retrieval: the right order is among the 5 candidates for all 133 exceptions that have one,
  and first for 91.7% (`eval/reports/candidate-retrieval.md`). Ranking by trigram similarity alone had
  found it in the top 5 for only 4 of 35 typo'd references, before the ranking put exact matches first.
- Rules-only exception desk: **0 harmful actions**; it decides 101 of the 133 decidable exceptions and
  sends 32 to a person (transposed references, and messy references whose amount another order shares)
  (`eval/reports/desk-rules-baseline.md`). That is the baseline an LLM desk has to beat.

### The LLM desk (opt-in; costs money on a paid tier)

Set the `DESK_*` variables for a model and `RUN_LLM_EVAL=1` in `.env` (`.env.example` has Groq's free
tier, OpenAI, Gemini and Ollama, plus the spend limit, subset size and concurrency), then:

```bash
npm run eval:llm
```

It runs the same scenario and writes `eval/reports/desk-llm-<model>.md`: harmful actions, decisions,
cost and latency, side by side with the rules. Rate limits are waited out (the provider's `Retry-After`);
the run stops early, and the report says how many exceptions were left, once `LLM_EVAL_MAX_USD` is spent
or a daily quota runs out. Without a key, the same command runs the free checks only: a model that knows the labels must pass
validation for all 133 decidable exceptions, and a model that always picks the first candidate is
rejected 104 times yet still harmful 31 times, which is why proposals go to a person.

### Load: one tenant's burst vs another tenant's file

`bash load/run-noisy-neighbour.sh` (Docker; k6 1.4.0) runs tenant B's small uploads alone, then
while tenant A uploads a burst of large files, in a throwaway Compose project. With 48 files of
10,000 rows from A, B's worst wait went from **75 s** (first in, first out) to **10 s** after ingestion
got priority by backlog (`load/reports/noisy-neighbour.md`).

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

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to set it up and what reviews look for. Please report security issues privately, as described in [SECURITY.md](SECURITY.md).

## License

[Functional Source License 1.1](LICENSE.md), with Apache 2.0 as the future license.

In plain words: you can read, run, change and learn from this code, use it inside your own company, and contribute back. What you can't do is offer it, or something built from it, as a competing commercial product or service. Two years after each version is released, that version also becomes available under Apache 2.0.
