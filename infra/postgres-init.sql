-- Runs once, as bench_admin, when the sqlbench PostgreSQL data directory is first created.
-- It creates bench_ro, the only role the host gateway uses to run agent SQL.

\set ON_ERROR_STOP on
\getenv ro_password BENCH_PG_RO_PASSWORD

CREATE ROLE bench_ro LOGIN PASSWORD :'ro_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

-- A session can turn default_transaction_read_only off again, so this is only a default.
-- The privileges below are what stop writes: bench_ro gets SELECT and USAGE and nothing else.
ALTER ROLE bench_ro SET default_transaction_read_only = on;
ALTER ROLE bench_ro SET statement_timeout = '30s';
ALTER ROLE bench_ro SET idle_in_transaction_session_timeout = '60s';

-- Every trial logs in as bench_ro, so these functions would show one agent another trial's SQL.
-- Synthetic evaluation runs as bench_ro in postgres; benchmark databases copy template1 below.
\connect postgres
SELECT format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', oid::regprocedure) FROM pg_proc
  WHERE proname ~ '^pg_stat_get_(activity$|backend_)' \gexec

-- Every benchmark database is created from template1 by bench_admin, so it inherits the
-- default privileges, the function revokes, and the schema lockdown set here.
\connect template1

SELECT format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', oid::regprocedure) FROM pg_proc
  WHERE proname ~ '^pg_stat_get_(activity$|backend_)' \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE bench_admin GRANT USAGE ON SCHEMAS TO bench_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE bench_admin GRANT SELECT ON TABLES TO bench_ro;

-- Database privileges are not copied from a template. After each CREATE DATABASE a loader
-- must run, with <db> replaced by the new database name:
--   REVOKE ALL ON DATABASE <db> FROM PUBLIC;
--   GRANT CONNECT ON DATABASE <db> TO bench_ro;
-- Without it, PUBLIC keeps the TEMPORARY privilege and bench_ro could create temp tables.
