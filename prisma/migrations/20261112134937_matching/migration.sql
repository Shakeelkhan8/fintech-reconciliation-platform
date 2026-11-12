-- CreateEnum
CREATE TYPE "expected_payment_status" AS ENUM ('open', 'reconciled', 'written_off');

-- CreateEnum
CREATE TYPE "exception_type" AS ENUM ('unmatched_remittance', 'ambiguous_match', 'amount_mismatch', 'already_reconciled', 'unsupported_line');

-- CreateEnum
CREATE TYPE "exception_status" AS ENUM ('open', 'assigned', 'resolved');

-- CreateTable
CREATE TABLE "expected_payments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "order_ref" TEXT NOT NULL,
    "counterparty" TEXT NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "expected_date" DATE NOT NULL,
    "status" "expected_payment_status" NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "expected_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "matches" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "external_transaction_id" UUID NOT NULL,
    "expected_payment_id" UUID NOT NULL,
    "pass" SMALLINT NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "ledger_transaction_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exceptions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "type" "exception_type" NOT NULL,
    "status" "exception_status" NOT NULL DEFAULT 'open',
    "external_transaction_id" UUID,
    "expected_payment_id" UUID,
    "details" JSONB NOT NULL,
    "assignee" TEXT,
    "resolution" TEXT,
    "resolved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "expected_payments_tenant_id_id_key" ON "expected_payments"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "expected_payments_tenant_id_counterparty_order_ref_key" ON "expected_payments"("tenant_id", "counterparty", "order_ref");

-- CreateIndex
CREATE UNIQUE INDEX "matches_tenant_id_external_transaction_id_key" ON "matches"("tenant_id", "external_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "matches_tenant_id_expected_payment_id_key" ON "matches"("tenant_id", "expected_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "matches_tenant_id_ledger_transaction_id_key" ON "matches"("tenant_id", "ledger_transaction_id");

-- CreateIndex
CREATE INDEX "exceptions_tenant_id_status_created_at_idx" ON "exceptions"("tenant_id", "status", "created_at");

-- AddForeignKey
ALTER TABLE "expected_payments" ADD CONSTRAINT "expected_payments_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_tenant_id_external_transaction_id_fkey" FOREIGN KEY ("tenant_id", "external_transaction_id") REFERENCES "external_transactions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_tenant_id_expected_payment_id_fkey" FOREIGN KEY ("tenant_id", "expected_payment_id") REFERENCES "expected_payments"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_tenant_id_ledger_transaction_id_fkey" FOREIGN KEY ("tenant_id", "ledger_transaction_id") REFERENCES "ledger_transactions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "exceptions" ADD CONSTRAINT "exceptions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "exceptions" ADD CONSTRAINT "exceptions_tenant_id_external_transaction_id_fkey" FOREIGN KEY ("tenant_id", "external_transaction_id") REFERENCES "external_transactions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "exceptions" ADD CONSTRAINT "exceptions_tenant_id_expected_payment_id_fkey" FOREIGN KEY ("tenant_id", "expected_payment_id") REFERENCES "expected_payments"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Hand-written invariants (docs/adr/0001) -------------------------------------------
ALTER TABLE "expected_payments"
  ADD CONSTRAINT "expected_payments_amount_positive" CHECK ("amount_minor" > 0),
  ADD CONSTRAINT "expected_payments_currency_iso" CHECK ("currency" ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT "expected_payments_order_ref_normalised" CHECK ("order_ref" = upper(btrim("order_ref")) AND "order_ref" <> '');

ALTER TABLE "matches"
  ADD CONSTRAINT "matches_amount_positive" CHECK ("amount_minor" > 0),
  ADD CONSTRAINT "matches_pass_known" CHECK ("pass" IN (0, 1, 2));

-- Pass 2 candidate lookup: open payments by counterparty, currency, amount, date.
CREATE INDEX "expected_payments_open_amount_idx"
  ON "expected_payments" ("tenant_id", "counterparty", "currency", "amount_minor", "expected_date")
  WHERE "status" = 'open';

-- At most one unresolved exception of a type per external row, so a re-run of the
-- matcher can never duplicate one.
CREATE UNIQUE INDEX "exceptions_one_open_per_row"
  ON "exceptions" ("tenant_id", "type", "external_transaction_id")
  WHERE "status" <> 'resolved' AND "external_transaction_id" IS NOT NULL;
