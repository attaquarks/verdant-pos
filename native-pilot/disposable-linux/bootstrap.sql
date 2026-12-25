-- Bootstrap only the compatible roles and schemas needed by this disposable
-- stack. Supabase Auth creates its own tables; Verdant supplies its real RLS.
create role anon nologin;
create role authenticated nologin;
create role authenticator noinherit login password :'rest_password';
grant anon, authenticated to authenticator;
create role supabase_auth_admin login password :'auth_password';
create schema auth authorization supabase_auth_admin;
create schema extensions;
create extension pgcrypto with schema extensions;
-- The isolated Auth service owns only its own data. PostgREST logs in as
-- authenticator and switches role from claims verified with the run-only key.
grant usage on schema public to anon, authenticated;
grant usage on schema extensions to supabase_auth_admin;
alter role supabase_auth_admin set search_path = auth, public, extensions;
