-- CreateEnum
CREATE TYPE "desk_action" AS ENUM ('manual_match', 'accept_short', 'flag_duplicate', 'needs_human');

-- CreateEnum
CREATE TYPE "desk_proposal_status" AS ENUM ('pending', 'escalated', 'accepted', 'rejected', 'superseded');

-- CreateTable
CREATE TABLE "desk_proposals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "exception_id" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "prompt_version" TEXT,
    "action" "desk_action" NOT NULL,
    "expected_payment_id" UUID,
    "rationale" TEXT NOT NULL,
    "valid" BOOLEAN NOT NULL,
    "attempts" SMALLINT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "latency_ms" INTEGER NOT NULL DEFAULT 0,
    "status" "desk_proposal_status" NOT NULL,
    "reviewed_by" TEXT,
    "reviewed_api_key_id" UUID,
    "review_note" TEXT,
    "reviewed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "desk_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "desk_proposals_tenant_id_status_created_at_idx" ON "desk_proposals"("tenant_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "desk_proposals_tenant_id_exception_id_key" ON "desk_proposals"("tenant_id", "exception_id");

-- AddForeignKey
ALTER TABLE "desk_proposals" ADD CONSTRAINT "desk_proposals_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "desk_proposals" ADD CONSTRAINT "desk_proposals_tenant_id_exception_id_fkey" FOREIGN KEY ("tenant_id", "exception_id") REFERENCES "exceptions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "desk_proposals" ADD CONSTRAINT "desk_proposals_tenant_id_expected_payment_id_fkey" FOREIGN KEY ("tenant_id", "expected_payment_id") REFERENCES "expected_payments"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;



-- Hand-written (docs/adr/0001) ---------------------------------------------------------
ALTER TABLE "desk_proposals"
  -- needs_human names no order; every other action names exactly one.
  ADD CONSTRAINT "desk_proposals_order_named"
    CHECK (("action" = 'needs_human') = ("expected_payment_id" IS NULL)),
  -- Only an actionable proposal waits for review; needs_human is escalated straight away.
  ADD CONSTRAINT "desk_proposals_status_fits_action"
    CHECK (("status" = 'escalated') = ("action" = 'needs_human')),
  -- A reviewed proposal records who and when; an unreviewed one records nothing.
  ADD CONSTRAINT "desk_proposals_review_recorded"
    CHECK (("status" IN ('accepted', 'rejected')) = ("reviewed_by" IS NOT NULL AND "reviewed_at" IS NOT NULL)),
  ADD CONSTRAINT "desk_proposals_counts_non_negative"
    CHECK ("attempts" >= 0 AND "input_tokens" >= 0 AND "output_tokens" >= 0 AND "cost_usd" >= 0 AND "latency_ms" >= 0);

-- The worker (table owner) writes proposals; the API reads them and records the review.
GRANT SELECT ON "desk_proposals" TO recon_api;
GRANT UPDATE ("status", "reviewed_by", "reviewed_api_key_id", "review_note", "reviewed_at")
  ON "desk_proposals" TO recon_api;

ALTER TABLE "desk_proposals" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "desk_proposals"
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
