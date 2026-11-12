-- The relay runs on a timer; this carries the originating trace to the webhook delivery.
ALTER TABLE "outbox_events" ADD COLUMN "trace_context" TEXT;
