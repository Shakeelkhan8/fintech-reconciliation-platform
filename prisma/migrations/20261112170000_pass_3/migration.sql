-- AlterEnum
ALTER TYPE "exception_type" ADD VALUE 'returned_order';

-- AlterEnum
ALTER TYPE "external_tx_status" ADD VALUE 'posted';

-- DropIndex
DROP INDEX "matches_tenant_id_external_transaction_id_key";

-- DropIndex
DROP INDEX "matches_tenant_id_ledger_transaction_id_key";

-- CreateIndex
CREATE INDEX "matches_tenant_id_ledger_transaction_id_idx" ON "matches"("tenant_id", "ledger_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "matches_tenant_id_external_transaction_id_expected_payment__key" ON "matches"("tenant_id", "external_transaction_id", "expected_payment_id");


-- Hand-written (docs/adr/0001)
ALTER TABLE "matches"
  DROP CONSTRAINT "matches_pass_known",
  ADD CONSTRAINT "matches_pass_known" CHECK ("pass" IN (0, 1, 2, 3));
