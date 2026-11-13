-- Candidate retrieval for the exception desk: trigram similarity between a remittance
-- reference and order refs. pg_trgm is a trusted extension (no superuser needed).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX "expected_payments_order_ref_trgm_idx"
  ON "expected_payments" USING gin ("order_ref" gin_trgm_ops);
