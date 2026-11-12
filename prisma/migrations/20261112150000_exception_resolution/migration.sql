-- CreateEnum
CREATE TYPE "exception_resolution" AS ENUM ('manual_match', 'accept_short', 'dismiss');

-- CreateEnum
CREATE TYPE "exception_action" AS ENUM ('opened', 'assigned', 'resolved');

-- AlterEnum
ALTER TYPE "external_tx_status" ADD VALUE 'dismissed';

-- AlterTable
-- Type change in place (Prisma generated DROP + ADD, which would lose data).
ALTER TABLE "exceptions" ADD COLUMN "resolution_note" TEXT,
  ALTER COLUMN "resolution" TYPE "exception_resolution" USING "resolution"::"exception_resolution";

-- CreateTable
CREATE TABLE "exception_events" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" UUID NOT NULL,
    "exception_id" UUID NOT NULL,
    "action" "exception_action" NOT NULL,
    "actor" TEXT NOT NULL,
    "api_key_id" UUID,
    "from_status" "exception_status",
    "to_status" "exception_status" NOT NULL,
    "details" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exception_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "exception_events_tenant_id_exception_id_id_idx" ON "exception_events"("tenant_id", "exception_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "exceptions_tenant_id_id_key" ON "exceptions"("tenant_id", "id");

-- AddForeignKey
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_tenant_id_exception_id_fkey" FOREIGN KEY ("tenant_id", "exception_id") REFERENCES "exceptions"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_keys"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Hand-written invariants (docs/adr/0001) -------------------------------------------
-- A resolved exception always says how; an unresolved one never does.
ALTER TABLE "exceptions"
  ADD CONSTRAINT "exceptions_resolution_iff_resolved"
    CHECK (("status" = 'resolved') = ("resolution" IS NOT NULL AND "resolved_at" IS NOT NULL)),
  ADD CONSTRAINT "exceptions_assigned_has_assignee"
    CHECK ("status" <> 'assigned' OR "assignee" IS NOT NULL);

ALTER TABLE "exception_events"
  ADD CONSTRAINT "exception_events_actor_present" CHECK (btrim("actor") <> '');

-- The audit trail is append-only, like the ledger.
CREATE TRIGGER "exception_events_append_only"
  BEFORE UPDATE OR DELETE ON "exception_events"
  FOR EACH ROW EXECUTE FUNCTION "ledger_reject_mutation"();

CREATE TRIGGER "exception_events_no_truncate"
  BEFORE TRUNCATE ON "exception_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_reject_mutation"();
