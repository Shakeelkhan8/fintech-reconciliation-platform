-- Webhook signing secrets are stored encrypted (AES-256-GCM, src/webhooks/secret-box.ts).
ALTER TABLE "webhook_endpoints" RENAME COLUMN "secret" TO "secret_encrypted";

-- Every new write must be sealed. NOT VALID skips rows written before this migration: encrypt them
-- with `node dist/cli/encrypt-webhook-secrets.js`, then
-- `ALTER TABLE webhook_endpoints VALIDATE CONSTRAINT webhook_endpoints_secret_sealed`.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_secret_sealed"
  CHECK ("secret_encrypted" ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$') NOT VALID;
