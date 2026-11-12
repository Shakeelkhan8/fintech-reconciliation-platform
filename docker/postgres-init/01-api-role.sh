#!/bin/sh
# Runs once, when the data volume is first created. The migration grants recon_api its privileges.
set -eu
psql -v ON_ERROR_STOP=1 -v password="$RECON_API_PASSWORD" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
CREATE ROLE recon_api LOGIN PASSWORD :'password';
SQL
