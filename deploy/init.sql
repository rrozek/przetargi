-- Roles `auth` (Better Auth, schema `auth`) and `serve` (the app server), run by the compose one-shot `dbinit` on every
-- `docker compose up` (psql, as the owner role). Idempotent: Postgres' own init scripts run only on an empty data
-- directory, and existing volumes predate this file. Tables come from schema.sql (bzp), app.sql (app, and the grants
-- of both roles there and on bzp) and Better Auth's migrations (auth). Passwords come from dbinit's environment and
-- are reset to it on every run, so changing one in .env takes effect at the next `docker compose up`.
\getenv owner_password PGPASSWORD
\getenv auth_password AUTH_DB_PASSWORD
\getenv serve_password SERVE_DB_PASSWORD
-- .env.example's placeholders contain "change-me": a copied .env stops here instead of running on a public password
SELECT format('DO $$BEGIN RAISE EXCEPTION %L; END$$', 'dbinit: ' || k || ' in .env is a placeholder or shorter than 16 characters (openssl rand -hex 32)')
  FROM (VALUES ('POSTGRES_PASSWORD', :'owner_password'), ('AUTH_DB_PASSWORD', :'auth_password'),
               ('SERVE_DB_PASSWORD', :'serve_password')) AS p(k, v)
 WHERE v ILIKE '%change-me%' OR length(v) < 16 \gexec

SELECT 'CREATE ROLE auth' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') \gexec
ALTER ROLE auth WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'auth_password';
-- Better Auth creates unqualified tables, so the role's search_path keeps them in its own schema
ALTER ROLE auth SET search_path = auth;
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION auth;
ALTER SCHEMA auth OWNER TO auth;  -- converges a schema `auth` created earlier by another role

-- The app server (`przetargi serve`) connects as `serve`, never as the owner: a superuser bypasses every grant, so
-- the app (or an SQL injection into it) would read auth's password hashes and tokens. It owns nothing; app.sql grants
-- it SELECT on the index and read-write on `app`, and it has no grant on `auth`
SELECT 'CREATE ROLE serve' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') \gexec
ALTER ROLE serve WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'serve_password';
