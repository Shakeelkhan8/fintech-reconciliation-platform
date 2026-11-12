-- Row-level security as a second line of tenant isolation, behind the tenant_id filters in
-- every query. The API connects as recon_api and sets app.tenant_id per transaction; a query
-- that forgets its tenant filter still sees only that tenant's rows, and a query run outside
-- a tenant transaction sees nothing. The worker and migrations connect as the table owner,
-- which RLS does not apply to (ENABLE, not FORCE): the matcher and the outbox relay work
-- across tenants by design.

-- The login and password are set outside migrations (docker/postgres-init, test setup).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'recon_api') THEN
    CREATE ROLE recon_api NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO recon_api;

-- Empty string, not NULL, once the setting has been used on a pooled connection.
CREATE FUNCTION current_tenant_id() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

-- The API key lookup happens before the tenant is known, so recon_api gets this function
-- instead of any access to api_keys.
CREATE FUNCTION api_key_lookup(p_key_sha256 text)
RETURNS TABLE (api_key_id uuid, tenant_id uuid, currency char(3))
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT k.id, t.id, t.currency
  FROM api_keys k JOIN tenants t ON t.id = k.tenant_id
  WHERE k.key_sha256 = p_key_sha256 AND k.revoked_at IS NULL
$$;
REVOKE ALL ON FUNCTION api_key_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_key_lookup(text) TO recon_api;

-- Only what the API does. No DELETE anywhere; tenants and api_keys not at all.
GRANT SELECT, INSERT ON ingestion_files TO recon_api;
GRANT SELECT ON ingestion_row_errors TO recon_api;
GRANT SELECT, UPDATE ON external_transactions TO recon_api;
GRANT SELECT, INSERT, UPDATE ON expected_payments TO recon_api;
GRANT SELECT, INSERT ON ledger_accounts, ledger_transactions, ledger_entries TO recon_api;
GRANT SELECT, INSERT ON matches TO recon_api;
GRANT SELECT, UPDATE ON exceptions TO recon_api;
GRANT SELECT, INSERT ON exception_events TO recon_api;
GRANT INSERT ON outbox_events TO recon_api;
GRANT SELECT, INSERT, UPDATE ON webhook_endpoints TO recon_api;
GRANT USAGE ON SEQUENCE ledger_entries_id_seq, exception_events_id_seq, outbox_events_id_seq TO recon_api;

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (id = current_tenant_id()) WITH CHECK (id = current_tenant_id());

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'api_keys', 'ingestion_files', 'ingestion_row_errors', 'external_transactions',
    'ledger_accounts', 'ledger_transactions', 'ledger_entries', 'expected_payments',
    'matches', 'exceptions', 'exception_events', 'outbox_events', 'webhook_endpoints'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) '
      'WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;
