#!/bin/sh
# Runs once, when the database volume is first created: makes the app's two
# runtime logins with the passwords from .env. Migrations grant them their
# verbs; neither may own objects, create roles or bypass row security.
set -eu

: "${BATMAIL_WEB_DB_PASSWORD:?set BATMAIL_WEB_DB_PASSWORD (npm run init)}"
: "${BATMAIL_WORKER_DB_PASSWORD:?set BATMAIL_WORKER_DB_PASSWORD (npm run init)}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set web_password="$BATMAIL_WEB_DB_PASSWORD" \
  --set worker_password="$BATMAIL_WORKER_DB_PASSWORD" <<'SQL'
SELECT format(
  'CREATE ROLE batmail_web WITH LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'web_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'batmail_web')
\gexec
SELECT format(
  'CREATE ROLE batmail_worker WITH LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'worker_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'batmail_worker')
\gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
