#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
DEPLOY="$SCRIPT_DIR/deploy-staging.sh"

assert_contains() {
    grep -F -- "$2" "$1" >/dev/null || {
        echo "FAIL: $1 lacks required staging safety contract: $2" >&2
        exit 1
    }
}

assert_contains "$DEPLOY" 'MAINTENANCE_LOCK=/run/lock/kamooni-staging-docker.lock'
assert_contains "$DEPLOY" 'flock -x 9'
assert_contains "$DEPLOY" 'scripts/validate-staging-compose.py'
assert_contains "$DEPLOY" 'compose up -d db minio mailpit'
assert_contains "$DEPLOY" 'APP_WEBNET_IP="$(docker inspect --format'
assert_contains "$DEPLOY" 'circles did not serve the exact target on its NGINX-shared network'
assert_contains "$DEPLOY" 'compose up -d --no-deps db minio mailpit mailpit_ui_proxy'
assert_contains "$DEPLOY" 'compose up -d --no-deps --force-recreate nginx'
assert_contains "$DEPLOY" 'compose stop mailpit_ui_proxy'
assert_contains "$DEPLOY" '[[ "$DEPLOY_CONTAINER_IMAGE_ID" == "$DEPLOY_IMAGE_ID" ]]'
assert_contains "$SCRIPT_DIR/staging_release.py" 'os.replace(name, LEDGER)'
assert_contains "$DEPLOY" '<<<"$PREFLIGHT_PIN"'
assert_contains "$DEPLOY" '<<<"$BUILD_PIN"'
assert_contains "$DEPLOY" 'readonly PREFLIGHT_PIN'
assert_contains "$DEPLOY" 'readonly BUILD_PIN'
assert_contains "$DEPLOY" 'ops_compose --profile onboarding-ops build registration_ops'
assert_contains "$DEPLOY" 'Usage: $0 <remote-branch> <expected-commit-sha> [--qualify-restricted-rollback]'
assert_contains "$DEPLOY" 'DEPLOY_SHA" != "$EXPECTED_DEPLOY_SHA"'

expected_sha_guard_line="$(grep -nF 'DEPLOY_SHA" != "$EXPECTED_DEPLOY_SHA"' "$DEPLOY" | cut -d: -f1)"
app_build_line="$(grep -nF 'compose build circles' "$DEPLOY" | cut -d: -f1)"
if [[ -z "$expected_sha_guard_line" || -z "$app_build_line" || "$expected_sha_guard_line" -ge "$app_build_line" ]]; then
    echo "FAIL: exact target guard must run before application or operator builds" >&2
    exit 1
fi

if grep -F -- 'docker-compose.staging-activation.yml' "$DEPLOY" >/dev/null; then
    echo "FAIL: normal staging deployment must never select the onboarding activation overlay" >&2
    exit 1
fi

version_line="$(grep -nF 'Version check passed for exact target' "$DEPLOY" | cut -d: -f1)"
ledger_line="$(grep -nF 'Recorded verified deployment' "$DEPLOY" | cut -d: -f1)"
if [[ -z "$version_line" || -z "$ledger_line" || "$version_line" -ge "$ledger_line" ]]; then
    echo "FAIL: verified-image ledger update must follow exact version verification" >&2
    exit 1
fi

assert_contains "$DEPLOY" '|| fail_public_services "storage functionality or anonymous-denial verification failed"'
storage_line="$(grep -nF 'release_gate accept "$BUILT_IMAGE_ID"' "$DEPLOY" | cut -d: -f1)"
publish_line="$(grep -nF 'release_gate publish "$BUILT_IMAGE_ID"' "$DEPLOY" | cut -d: -f1)"
assert_contains "$DEPLOY" '<<<"$PROBE_PIN"'
[[ "$version_line" -lt "$storage_line" && "$storage_line" -lt "$publish_line" && "$publish_line" -lt "$ledger_line" ]]

app_ready_line="$(grep -nF 'circles did not serve the exact target on its NGINX-shared network' "$DEPLOY" | cut -d: -f1)"
nginx_recreate_line="$(grep -nF 'compose up -d --no-deps --force-recreate nginx' "$DEPLOY" | cut -d: -f1)"
if [[ -z "$app_ready_line" || -z "$nginx_recreate_line" || "$app_ready_line" -ge "$nginx_recreate_line" ]]; then
    echo "FAIL: NGINX must be recreated only after shared-network application readiness" >&2
    exit 1
fi

for forbidden in 'docker volume rm' 'docker system prune' 'docker compose down -v'; do
    if grep -F -- "$forbidden" "$DEPLOY" >/dev/null; then
        echo "FAIL: deployment contains destructive operation: $forbidden" >&2
        exit 1
    fi
done

assert_contains "$DEPLOY" 'mongosh --nodb --quiet'
if grep -F 'mongosh "$MONGODB_URI"' "$DEPLOY" || grep -F 'compose logs' "$DEPLOY"; then exit 1; fi
before="$(grep -nF 'PREFLIGHT_PIN="$(release_gate before' "$DEPLOY" | cut -d: -f1)"
built="$(grep -nF 'BUILD_PIN="$(release_gate built' "$DEPLOY" | cut -d: -f1)"
stop="$(grep -n '^compose stop circles' "$DEPLOY" | cut -d: -f1)"
[[ "$before" -lt "$app_build_line" && "$built" -lt "$stop" ]]
# Both checks run outside the shutdown guard. A busy pilot must never be stopped.
window='python3 -B "$SCRIPT_DIR/staging_release.py" window'
[[ "$(grep -Fc "$window" "$DEPLOY")" == 2 ]]
first="$(grep -nF "$window" "$DEPLOY" | head -1 | cut -d: -f1)"
last="$(grep -nF "$window" "$DEPLOY" | tail -1 | cut -d: -f1)"
armed="$(grep -n '^UNVERIFIED=true$' "$DEPLOY" | cut -d: -f1)"
[[ "$first" -lt "$before" && "$last" -gt "$built" && "$last" -lt "$armed" && "$armed" -lt "$stop" ]]
if grep -Eq 'meetings[.]yml|--profile meetings|/idle|staging-meeting-guards' "$DEPLOY"; then exit 1; fi

# Only the isolated pilot may perform a draining /idle request. Fake Compose only.
source "$SCRIPT_DIR/staging-meeting-guards.sh"
compose() {
    case "$*" in
        "--profile meetings ps -q meeting-gateway")
            [[ "$pilot_state" != unknown ]] || return 1
            if [[ "$pilot_state" != absent ]]; then echo "gateway"; fi ;;
        *'fetch("http://127.0.0.1:8080/idle")'*) [[ "$pilot_state" == idle ]] ;;
        *) return 1 ;;
    esac
}
for pilot_state in unknown busy; do
    if pilot_require_idle 2>/dev/null; then echo "Unsafe pilot state accepted" >&2; exit 1; fi
done
for pilot_state in absent idle; do pilot_require_idle; done
for entry in "$DEPLOY" "$SCRIPT_DIR/staging-onboarding-control.sh"; do
    validator_line="$(grep -nF 'env-file "$ENV_FILE"' "$entry" | head -1 | cut -d: -f1)"
    export_line="$(grep -nFx 'export COMPOSE_PROFILES="" COMPOSE_REMOVE_ORPHANS=false' "$entry" | cut -d: -f1)"
    docker_line="$(grep -n 'docker compose' "$entry" | head -1 | cut -d: -f1)"
    [[ -n "$export_line" && "$validator_line" -lt "$export_line" && "$export_line" -lt "$docker_line" ]]
    if grep -Fq -- '--remove-orphans' "$entry"; then exit 1; fi
done
echo "Staging deployment safety checks passed."
