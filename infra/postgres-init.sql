-- Runs once, as bench_admin, when the sqlbench PostgreSQL data directory is first created.
-- It creates bench_ro, the only role the host gateway uses to run agent SQL. buildDatabase creates
-- bench_owner_<dbId>, one unprivileged role per database that runs its corpus scripts and owns it.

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

-- Every benchmark database is a copy of template1, so it inherits the function revokes and the
-- schema lockdown set here.
\connect template1

SELECT format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', oid::regprocedure) FROM pg_proc
  WHERE proname ~ '^pg_stat_get_(activity$|backend_)' \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Database privileges are not copied from a template, so buildDatabase revokes PUBLIC's and grants
-- bench_ro SELECT, then CONNECT last, once the new database passes its checks.
