-- Hand-written invariants that schema.prisma cannot express (docs/adr/0001).
-- Prisma does not manage CHECK constraints, functions or triggers; the partial index is
-- covered by the drift check in CI (`npm run db:drift`).

-- Format and money checks ---------------------------------------------------------------
ALTER TABLE "tenants"
  ADD CONSTRAINT "tenants_currency_iso" CHECK ("currency" ~ '^[A-Z]{3}$');

ALTER TABLE "ingestion_files"
  ADD CONSTRAINT "ingestion_files_sha256_hex" CHECK ("file_sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "ingestion_files_size_positive" CHECK ("size_bytes" > 0);

ALTER TABLE "external_transactions"
  ADD CONSTRAINT "external_tx_amounts_non_negative" CHECK ("gross_minor" >= 0 AND "fee_minor" >= 0),
  ADD CONSTRAINT "external_tx_net_is_gross_minus_fee" CHECK ("net_minor" = "gross_minor" - "fee_minor"),
  ADD CONSTRAINT "external_tx_currency_iso" CHECK ("currency" ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT "external_tx_row_sha256_hex" CHECK ("row_sha256" ~ '^[0-9a-f]{64}$');

ALTER TABLE "ledger_accounts"
  ADD CONSTRAINT "ledger_accounts_currency_iso" CHECK ("currency" ~ '^[A-Z]{3}$');

ALTER TABLE "ledger_entries"
  ADD CONSTRAINT "ledger_entries_amount_positive" CHECK ("amount_minor" > 0);

-- Matcher claim path: only unmatched rows that are due --------------------------------
CREATE INDEX "external_transactions_unmatched_due_idx"
  ON "external_transactions" ("tenant_id", "next_attempt_at")
  WHERE "status" = 'unmatched';

-- Ledger: every transaction balances, checked at COMMIT --------------------------------
-- Deferred so a posting can insert its transaction row and entries in any order inside
-- one DB transaction. Runs once per inserted row; v0.1 postings have 2-3 entries.
CREATE FUNCTION "ledger_assert_balanced"(p_tenant uuid, p_tx uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  entry_count int;
  unbalanced  text;
BEGIN
  SELECT count(*) INTO entry_count
    FROM "ledger_entries" WHERE "tenant_id" = p_tenant AND "transaction_id" = p_tx;
  IF entry_count < 2 THEN
    RAISE EXCEPTION 'ledger transaction % has % entries; at least 2 are required', p_tx, entry_count
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT "currency" INTO unbalanced
    FROM "ledger_entries" WHERE "tenant_id" = p_tenant AND "transaction_id" = p_tx
    GROUP BY "currency"
    HAVING sum(CASE "side" WHEN 'debit' THEN "amount_minor" ELSE -"amount_minor" END) <> 0
    LIMIT 1;
  IF unbalanced IS NOT NULL THEN
    RAISE EXCEPTION 'ledger transaction % does not balance in %', p_tx, unbalanced
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

CREATE FUNCTION "ledger_entries_balanced_trg"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "ledger_assert_balanced"(NEW."tenant_id", NEW."transaction_id");
  RETURN NULL;
END $$;

CREATE FUNCTION "ledger_transactions_balanced_trg"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "ledger_assert_balanced"(NEW."tenant_id", NEW."id");
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER "ledger_entries_balanced"
  AFTER INSERT ON "ledger_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ledger_entries_balanced_trg"();

-- Catches a transaction row committed with no entries at all.
CREATE CONSTRAINT TRIGGER "ledger_transactions_balanced"
  AFTER INSERT ON "ledger_transactions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ledger_transactions_balanced_trg"();

-- Ledger: append-only. Corrections are reversing transactions. ------------------------
CREATE FUNCTION "ledger_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER "ledger_entries_append_only"
  BEFORE UPDATE OR DELETE ON "ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION "ledger_reject_mutation"();

CREATE TRIGGER "ledger_entries_no_truncate"
  BEFORE TRUNCATE ON "ledger_entries"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_reject_mutation"();

CREATE TRIGGER "ledger_transactions_append_only"
  BEFORE UPDATE OR DELETE ON "ledger_transactions"
  FOR EACH ROW EXECUTE FUNCTION "ledger_reject_mutation"();

CREATE TRIGGER "ledger_transactions_no_truncate"
  BEFORE TRUNCATE ON "ledger_transactions"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_reject_mutation"();
