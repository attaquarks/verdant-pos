#!/usr/bin/env bash
# Disposable only: all services run on one internal Docker network, with no
# published ports, no host mounts, no Supabase CLI link, and no live credentials.
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_OS:-} != Linux || ${GITHUB_REPOSITORY:-} != attaquarks/verdant-pos || ${GITHUB_REF:-} != refs/heads/pilot/native-cloud-20261212 || ${GITHUB_WORKFLOW:-} != 'Verdant disposable Linux' ]]; then
  printf '%s\n' 'Disposable stack refused: expected the approved Linux pilot job.' >&2
  exit 2
fi
cd -- "$(dirname -- "$0")/../.."
[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ ]]
# Use only the local daemon and a fresh Docker client configuration, never
# existing registry logins, proxy settings or a remote Docker context.
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
root=native-pilot/disposable-linux
# Explicit immutable image references for public upstream images.
pg=postgres:17.11-bookworm@sha256:665dc7b37ac52a17e298511414c21d23ffa4e6a6ef6225b3e5d59c7afb35e994
auth=supabase/gotrue:v2.189.0@sha256:385184459f57569c54c25209f51f3b2be99ddd7c4ce9e3555b5d3eea8447b7cf
rest=postgrest/postgrest:v14.1@sha256:e9490aa503a5fb07d8e8c80da46e5c0c193894e583b59ed9077e74c4101ffae2
node_image=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
migrations=(202610280001_core.sql 202610280002_workflow_hardening.sql 202610280003_locking_and_membership_revocation.sql)
for file in "${migrations[@]}"; do [[ -f supabase/migrations/$file && ! -L supabase/migrations/$file ]]; done
sha256sum --check --status "$root/reviewed-schema.sha256"
random() { node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))'; }
name="verdant-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-$(random | cut -c1-10)"
config=$(mktemp -d)
D=(docker --config "$config" --host unix:///var/run/docker.sock)
phase='fetch pinned public images'
containers=()
network_created=false
cleanup() {
  local status=$? cleanup_failed=0
  trap - EXIT INT TERM
  for container in "${containers[@]}"; do
    if "${D[@]}" container inspect "$container" >/dev/null 2>&1; then
      "${D[@]}" rm -fv "$container" >/dev/null 2>&1 || cleanup_failed=1
    fi
  done
  if [[ $network_created == true ]]; then
    "${D[@]}" network rm "$name" >/dev/null 2>&1 || cleanup_failed=1
  fi
  rm -rf -- "$config" || cleanup_failed=1
  if (( status != 0 || cleanup_failed != 0 )); then
    printf '::error title=Verdant disposable Linux::Failed during %s or while tearing down test resources.\n' "$phase" >&2
    exit 1
  fi
  printf '%s\n' '::notice title=Verdant disposable Linux::Disposed of the isolated network, services and synthetic records.'
}
trap cleanup EXIT
trap 'exit 1' INT TERM
for image in "$pg" "$auth" "$rest" "$node_image"; do "${D[@]}" pull --platform linux/amd64 "$image" >/dev/null; done
phase='create the private runner network'
"${D[@]}" network create --internal "$name" >/dev/null
network_created=true
pg_password=$(random); auth_password=$(random); rest_password=$(random); jwt_secret=$(random); synthetic_password=$(random)
phase='start clean disposable Postgres'
containers+=("$name-db")
"${D[@]}" run -d --name "$name-db" --network "$name" --network-alias ledger-db \
  --label verdant.scope=synthetic --tmpfs /var/lib/postgresql/data:rw,size=512m \
  -e POSTGRES_DB=verdant_disposable -e "POSTGRES_PASSWORD=$pg_password" "$pg" >/dev/null
sql() { "${D[@]}" exec -i "$name-db" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d verdant_disposable "$@"; }
for ((i=0;i<60;i++)); do
  if "${D[@]}" exec "$name-db" pg_isready -q -h 127.0.0.1 -U postgres -d verdant_disposable; then break; fi
  sleep 1
done
sql -v "rest_password=$rest_password" -v "auth_password=$auth_password" < "$root/bootstrap.sql" >/dev/null
phase='start real Supabase Auth without mail'
containers+=("$name-auth")
"${D[@]}" run -d --name "$name-auth" --network "$name" --network-alias fixture-auth \
  --label verdant.scope=synthetic -e API_EXTERNAL_URL=http://fixture-auth:9999 -e GOTRUE_SITE_URL=http://fixture-auth:9999 \
  -e GOTRUE_API_HOST=0.0.0.0 -e GOTRUE_API_PORT=9999 -e GOTRUE_DB_DRIVER=postgres \
  -e "GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:$auth_password@ledger-db:5432/verdant_disposable?sslmode=disable&search_path=auth" \
  -e GOTRUE_DB_NAMESPACE=auth -e GOTRUE_DISABLE_SIGNUP=false -e GOTRUE_EXTERNAL_EMAIL_ENABLED=true -e GOTRUE_MAILER_AUTOCONFIRM=true \
  -e "GOTRUE_JWT_SECRET=$jwt_secret" -e GOTRUE_JWT_AUD=authenticated -e GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated \
  "$auth" >/dev/null
phase='start private disposable test client'
containers+=("$name-check")
"${D[@]}" run -d --name "$name-check" --network "$name" --label verdant.scope=synthetic \
  --user node -e "VERDANT_SYNTHETIC_PASSWORD=$synthetic_password" "$node_image" sleep 600 >/dev/null
check() { "${D[@]}" exec -i "$name-check" node --input-type=module - "$@" < "$root/check.mjs"; }
phase='wait for Auth migrations'
check auth-ready
phase='apply only reviewed Verdant core schema'
sql < "$root/claims.sql" >/dev/null
for file in "${migrations[@]}"; do sql < "supabase/migrations/$file" >/dev/null; done
phase='start real PostgREST with ordinary user roles'
containers+=("$name-rest")
"${D[@]}" run -d --name "$name-rest" --network "$name" --network-alias fixture-rest --label verdant.scope=synthetic \
  -e "PGRST_DB_URI=postgres://authenticator:$rest_password@ledger-db:5432/verdant_disposable" \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e "PGRST_JWT_SECRET=$jwt_secret" -e PGRST_JWT_AUD=authenticated \
  "$rest" >/dev/null
check rest-ready
phase='create two synthetic shops and test staff'
read -r shop_a staff < <(check seed)
uuid='^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
[[ $shop_a =~ $uuid && $staff =~ $uuid ]]
sql -v "shop_id=$shop_a" -v "staff_id=$staff" <<'SQL'
insert into public.shop_memberships(shop_id,user_id,role) values (:'shop_id'::uuid,:'staff_id'::uuid,'staff');
SQL
phase='verify ordinary Auth, ledger and shop permissions'
check verify
