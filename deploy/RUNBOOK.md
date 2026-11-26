# Runbook: one VPS with Docker Compose

Production is the same Compose stack as local, plus `deploy/compose.prod.yml`: only Caddy is
published (80/443, automatic HTTPS), every password comes from `deploy/.env.prod`, services restart
on failure, and a backup container dumps the database every 24 hours. ADR 0003 has the reasoning.

```sh
COMPOSE="docker compose -f docker-compose.yml -f deploy/compose.prod.yml --env-file deploy/.env.prod"
```

## First deploy

1. A VPS with Docker Engine and the Compose plugin; ports 80 and 443 open, 22 for you, nothing else.
2. Point the domain's DNS A record at the server and wait until it resolves.
3. `git clone` the repository (deploy key, read-only), then
   `cp deploy/.env.prod.example deploy/.env.prod`, fill it in, `chmod 600 deploy/.env.prod`.
4. `$COMPOSE up -d --build --wait`
5. Check: `curl -fsS https://$DOMAIN/health/ready` returns 200, and `$COMPOSE logs caddy` shows the
   certificate was obtained.
6. Create the first tenant: `$COMPOSE exec worker node dist/cli/create-tenant.js "Name" PKR`. It prints
   the API key once.

## Update

```sh
git pull && $COMPOSE up -d --build --wait
```

Migrations run first (`migrate` must finish before api and worker start). A failed migration leaves
the old containers running; read `$COMPOSE logs migrate`.

## Backups

- `backup` writes `recon-<UTC time>.dump` (pg_dump custom format) to the `backups` volume at start and
  every 24 h, keeps `BACKUP_KEEP_DAYS` days, and logs `backup ok` or `backup FAILED`.
- **Copy them off the server.** A backup on the same disk does not survive the disk. For example, a
  nightly cron on another machine: `scp vps:/var/lib/docker/volumes/recon_backups/_data/*.dump ...`.
- Back up `deploy/.env.prod` too, above all `WEBHOOK_SECRET_KEY`.
- Uploaded statement files (`uploads` volume) are not in the dump. They are evidence, not state:
  every row parsed from them is in the database.

## Restore (tested: see below)

```sh
$COMPOSE stop api worker
$COMPOSE exec -T postgres sh -c 'dropdb -U recon --force recon && createdb -U recon recon'
$COMPOSE exec -T postgres pg_restore -U recon -d recon --no-owner < recon-<time>.dump
$COMPOSE up -d --wait
```

The `recon_api` role lives outside the dump (it is a cluster role), so restoring into the same server
keeps it. On a new server it is created from `RECON_API_PASSWORD` when the volume is first made.

## Rotating passwords

- `RECON_API_PASSWORD`: `$COMPOSE exec postgres psql -U recon -c "ALTER ROLE recon_api PASSWORD '<new>'"`,
  update `.env.prod`, `$COMPOSE up -d api`.
- `POSTGRES_PASSWORD`: the same with `ALTER ROLE recon`, then restart everything.
- `WEBHOOK_SECRET_KEY`: no rotation yet; changing it makes every stored secret undecryptable, so each
  endpoint must be registered again.

## When something is wrong

| Symptom | Look at |
|---|---|
| 502 from Caddy | `$COMPOSE ps`; `$COMPOSE logs api` (the API refuses to start as a role that bypasses RLS) |
| Uploads stay `received` | `$COMPOSE logs worker`; the stuck-file sweep re-enqueues after 5 minutes |
| Webhook not delivered | the `webhooks` queue's failed set (dead letters); `secret cannot be decrypted` means a wrong `WEBHOOK_SECRET_KEY` |
| Disk filling up | `docker system df`; old dumps beyond `BACKUP_KEEP_DAYS` are pruned only after a successful dump |
