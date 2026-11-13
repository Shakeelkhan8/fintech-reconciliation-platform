-- AlterEnum
ALTER TYPE "exception_type" ADD VALUE 'match_reversed';

-- DropIndex
DROP INDEX "matches_tenant_id_expected_payment_id_key";

-- DropIndex
DROP INDEX "matches_tenant_id_external_transaction_id_expected_payment__key";

-- AlterTable
ALTER TABLE "matches" ADD COLUMN     "reversal_ledger_transaction_id" UUID,
ADD COLUMN     "reversed_at" TIMESTAMPTZ(6);

-- CreateIndex
CREATE INDEX "matches_tenant_id_external_transaction_id_idx" ON "matches"("tenant_id", "external_transaction_id");

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_tenant_id_reversal_ledger_transaction_id_fkey" FOREIGN KEY ("tenant_id", "reversal_ledger_transaction_id") REFERENCES "ledger_transactions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Hand-written (docs/adr/0001) ---------------------------------------------------------
-- A reversed match stays as history, so "one match per payment" holds for active matches only.
CREATE UNIQUE INDEX "matches_active_payment_key"
  ON "matches" ("tenant_id", "expected_payment_id") WHERE "reversed_at" IS NULL;
CREATE UNIQUE INDEX "matches_active_line_payment_key"
  ON "matches" ("tenant_id", "external_transaction_id", "expected_payment_id") WHERE "reversed_at" IS NULL;

ALTER TABLE "matches"
  ADD CONSTRAINT "matches_reversal_complete"
  CHECK (("reversed_at" IS NULL) = ("reversal_ledger_transaction_id" IS NULL));

-- A ledger transaction is reversed at most once.
CREATE UNIQUE INDEX "ledger_transactions_reversed_once"
  ON "ledger_transactions" ("tenant_id", "reverses_id") WHERE "reverses_id" IS NOT NULL;

-- Reversing a match is an API action: mark matches reversed, open the follow-up exception.
GRANT UPDATE ("reversed_at", "reversal_ledger_transaction_id") ON "matches" TO recon_api;
GRANT INSERT ON "exceptions" TO recon_api;
