#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
control="$repo_dir/scripts/production-onboarding-control.sh"
deploy="$repo_dir/deploy-genesis2.sh"
activation="$repo_dir/docker-compose.production-activation.yml"
ops="$repo_dir/docker-compose.production-ops.yml"
production="$repo_dir/docker-compose.yml"
validator="$repo_dir/scripts/validate-production-onboarding-activation.py"
runtime_validator="$repo_dir/scripts/verify-production-onboarding-runtime.py"
application_image_validator="$repo_dir/scripts/verify-production-application-image.py"
verifier_validator="$repo_dir/scripts/validate-routing-operator-verifier.py"

bash -n "$control"
bash -n "$deploy"
bash -n "$repo_dir/scripts/test-postmark-canary-cleanup.sh"
bash -n "$repo_dir/scripts/test-watchdog-alert-canary-control.sh"
bash -n "$repo_dir/scripts/test-verify-provisioned-account-control.sh"
bash -n "$repo_dir/scripts/test-production-paused-onboarding-deploy.sh"
bash -n "$repo_dir/scripts/test-production-status-ancestor-sha.sh"
bash -n "$repo_dir/scripts/test-production-application-sha-verification.sh"
for executable in "$control" "$validator" "$runtime_validator" "$application_image_validator" "$verifier_validator"; do
    [[ -x "$executable" ]] || { echo "required production onboarding tool is not executable: $executable" >&2; exit 1; }
done

for required in \
    'set +x' \
    'trap cleanup_temporary_files EXIT' \
    'LOCK_FILE="/run/lock/circles-production-docker.lock"' \
    'LOCK_TIMEOUT_SECONDS=120' \
    'flock -w "$LOCK_TIMEOUT_SECONDS" 9' \
    'origin-eligible' \
    'token-separation' \
    'operations-idle' \
    'run_ops activation-readiness' \
    'activation-ready' \
    'SECRET_DIR="/root/circles/onboarding-secrets"' \
    'build-operator)' \
    'require_activation_file' \
    'require_operator_verifier' \
    'require_terminal_confirmation PREPARE_PENDING_REGISTRATION_INDEXES' \
    'prepare-indexes --confirm PREPARE_PENDING_REGISTRATION_INDEXES' \
    'route-set --expected' \
    'verify_application activation' \
    'python3 "$RUNTIME_VALIDATOR" endpoint' \
    '"$expected_sha" "$container_ip"' \
    'runtime_status_summary()' \
    'operations-status --users-dir /circles/users --runtime-summary "$runtime_summary"' \
    'deactivate-services' \
    'recover-default-services' \
    'RECOVER_DEFAULT_SERVICES' \
    'postmark-canary)' \
    'POSTMARK_CANARY_SCRIPT=' \
    'POSTMARK_CANARY_ENV_FILE="$env_file"' \
    'write_postmark_canary_environment "$container_id"' \
    'env_file="$POSTMARK_CANARY_ENV_FILE"' \
    'SEND_POSTMARK_VERIFICATION_CANARY' \
    'await runCanaryCli();' \
    '--network bridge' \
    '--env-file "$env_file"' \
    '--cap-drop ALL' \
    '--security-opt no-new-privileges --user node' \
    'watchdog-alert-canary)' \
    'WATCHDOG_ALERT_CANARY_SCRIPT=' \
    'SEND_WATCHDOG_ALERT_CANARY' \
    'await runWatchdogAlertCanaryCli();' \
    'verify-provisioned-account)' \
    'Completed account handle:' \
    'run_ops verify-provisioned-account --users-dir /circles/users' \
    'command_name" == "deploy-paused-services"' \
    'exec "$APP_DIR/deploy-genesis2.sh" main --paused-onboarding "$1"' \
    'verify_running_application_status_identity_if_present' \
    'verify_application_image_metadata' \
    'git -C "$REPO_DIR" cat-file -e' \
    'git -C "$REPO_DIR" merge-base --is-ancestor' \
    'verify_recovery_application_image' \
    'require_failed_application_state' \
    '--pull=never --network none --read-only' \
    'verify-production-application-image.py' \
    'fail_public_services'; do
    grep -Fq -- "$required" "$control" || { echo "missing production control contract: $required" >&2; exit 1; }
done

for forbidden in \
    '--operator-token' \
    'REGISTRATION_ROUTING_OPERATOR_TOKEN;' \
    'KAMOONI_POSTMARK_CANARY_CLI' \
    'env_file="$(write_postmark_canary_environment' \
    'fetch(`http://127.0.0.1' \
    'docker compose down' \
    'docker volume rm' \
    'rm -rf'; do
    if grep -Fq -- "$forbidden" "$control"; then
        echo "production control contains forbidden operation: $forbidden" >&2
        exit 1
    fi
done

if grep -Fq -- 'PENDING_REGISTRATION_TOKEN_HMAC_KEY=' "$control"; then
    echo "production control must not assign or display the HMAC key" >&2
    exit 1
fi
if grep -Fq '[[ "$GIT_SHA" == "$ORIGIN_SHA" ]]' "$control"; then
    echo "production control still blocks rollback with a global origin/main equality check" >&2
    exit 1
fi
grep -Fq 'origin-eligible' "$control"
grep -Fq 'token-separation' "$control"
grep -Fq 'operations-idle' "$control"
if grep -Eq -- '-e[[:space:]]+REGISTRATION_ROUTING_OPERATOR_TOKEN([=[:space:]]|$)' "$control"; then
    echo "production control passes the raw routing operator token through Docker metadata" >&2
    exit 1
fi
if grep -Eq 'echo .*operator_token|echo .*HMAC' "$control"; then
    echo "production control may disclose an operator token or HMAC" >&2
    exit 1
fi
if grep -Fq -- 'run --rm --no-deps --no-build' "$control" "$deploy"; then
    echo "docker compose run uses unsupported --no-build instead of --pull never" >&2
    exit 1
fi
grep -Fq 'run --rm --no-deps --pull never -T registration_ops' "$control"
grep -Fq 'run --rm --no-deps --pull never --interactive=false -T registration_ops route-status' "$deploy"
grep -Fq 'docker image inspect "circles-registration-ops:$GIT_SHA"' "$deploy"
docker compose run --help 2>/dev/null | grep -Fq -- '--pull string'

grep -Fq 'PRODUCTION_LOCK_FILE="/run/lock/circles-production-docker.lock"' "$deploy"
grep -Fq 'PRODUCTION_LOCK_TIMEOUT_SECONDS=120' "$deploy"
grep -Fq 'flock -w "$PRODUCTION_LOCK_TIMEOUT_SECONDS" 9' "$deploy"
grep -Fq 'registration_ops route-status' "$deploy"
grep -Fq 'EXPECTED_ROUTING_MODE="legacy"' "$deploy"
grep -Fq 'route-status "$EXPECTED_ROUTING_MODE"' "$deploy"
grep -Fq 'normal production deployment is blocked while registration routing is not legacy' "$deploy"
grep -Fq 'require_application_runtime_environment CRON_SECRET' "$control" || {
    echo "preflight does not require CRON_SECRET" >&2
    exit 1
}

route_guard_line="$(grep -nF 'registration_ops route-status' "$deploy" | head -1 | cut -d: -f1)"
app_build_line="$(grep -nF '"${BASE_COMPOSE[@]}" build circles cron' "$deploy" | head -1 | cut -d: -f1)"
[[ -n "$route_guard_line" && -n "$app_build_line" && "$route_guard_line" -lt "$app_build_line" ]] || {
    echo "registration routing guard must run before the application build and mutation window" >&2
    exit 1
}

assert_order() {
    local first="$1" second="$2" first_line second_line
    first_line="$(grep -nF -- "$first" "$control" | head -1 | cut -d: -f1)"
    second_line="$(grep -nF -- "$second" "$control" | head -1 | cut -d: -f1)"
    [[ -n "$first_line" && -n "$second_line" && "$first_line" -lt "$second_line" ]] || {
        echo "production control ordering failed: $first before $second" >&2
        exit 1
    }
}

assert_order 'stop production NGINX before activation' 'force-recreate circles'
assert_order 'verify_application activation "$deployment_id"' 'production NGINX refresh failed after activation'
assert_order 'require_route_mode paused' 'stop production NGINX before deactivation'
assert_order 'verify_application default' 'production NGINX refresh failed after deactivation'

grep -Fq 'KAMOONI_PRODUCTION_ONBOARDING_ACTIVATION_CONFIRM:?' "$activation"
grep -Fq 'PENDING_REGISTRATION_ENABLED: "true"' "$activation"
grep -Fq 'PENDING_REGISTRATION_JOURNEY_READY: "true"' "$activation"
grep -Fq 'PENDING_REGISTRATION_TOKEN_HMAC_KEY: ${PENDING_REGISTRATION_TOKEN_HMAC_KEY:?' "$activation"
grep -Fq 'REGISTRATION_DEPLOYMENT_ID: ${REGISTRATION_DEPLOYMENT_ID:?' "$activation"
grep -Fq 'ONBOARDING_ALERT_EMAIL: ${ONBOARDING_ALERT_EMAIL:?' "$activation"

for required in \
    'read_only: true' \
    'cap_drop:' \
    '- ALL' \
    'no-new-privileges:true' \
    'circles_users:/circles/users:ro'; do
    grep -Fq -- "$required" "$ops" || { echo "operator overlay is missing: $required" >&2; exit 1; }
done
if grep -Eq 'ports:|expose:' "$ops"; then
    echo "operator overlay publishes or exposes a port" >&2
    exit 1
fi
if grep -Fq 'PENDING_REGISTRATION_TOKEN_HMAC_KEY' "$ops"; then
    echo "operator overlay receives the pending-registration HMAC key" >&2
    exit 1
fi

grep -Fq 'PENDING_REGISTRATION_ENABLED=false' "$production"
grep -Fq 'PENDING_REGISTRATION_JOURNEY_READY=false' "$production"
grep -Fq 'PENDING_REGISTRATION_TOKEN_HMAC_KEY=' "$production"
grep -Fq '.env.production.activation' "$repo_dir/.dockerignore"
grep -Fq '.env.production.activation' "$repo_dir/.gitignore"
if grep -Fqi 'mailpit' "$production"; then
    echo "production Compose contains Mailpit configuration" >&2
    exit 1
fi
if grep -Fq 'docker-compose.production-activation.yml' "$production"; then
    echo "ordinary production Compose references the activation overlay" >&2
    exit 1
fi
canary_functions="$(sed -n '/^write_postmark_canary_environment() {/,/^run_completed_account_verification() {/p' "$control")"
if grep -Fq 'MONGODB_URI' <<<"$canary_functions"; then
    echo "production control must not pass database credentials to the Postmark canary" >&2
    exit 1
fi
if grep -Eq -- '--mount|--volume|/var/run/docker.sock' <<<"$canary_functions"; then
    echo "production control must not attach volumes or the Docker socket to the Postmark canary" >&2
    exit 1
fi
watchdog_canary_function="$(sed -n '/^run_watchdog_alert_canary()/,/^}/p' "$control")"
if grep -Eq -- '--env-file|--env[[:space:]]+[^[:space:]]*(POSTMARK|ONBOARDING_ALERT)' <<<"$watchdog_canary_function"; then
    echo "watchdog alert canary must not place credentials or recipients in Docker metadata" >&2
    exit 1
fi
if ! grep -Fq 'printf '\''%s\n'\'' "$origin" "$transport" "$token" "$sender" "$recipient" | \' \
    <<<"$watchdog_canary_function"; then
    echo "watchdog alert canary must provide runtime values over stdin" >&2
    exit 1
fi
watchdog_confirmation_line="$(grep -nF 'require_terminal_confirmation SEND_WATCHDOG_ALERT_CANARY' \
    <<<"$watchdog_canary_function" | cut -d: -f1)"
watchdog_route_recheck_line="$(grep -nF 'require_route_mode legacy' <<<"$watchdog_canary_function" | tail -1 | cut -d: -f1)"
watchdog_idle_recheck_line="$(grep -nF 'require_activation_ready' <<<"$watchdog_canary_function" | tail -1 | cut -d: -f1)"
watchdog_send_line="$(grep -nF 'docker run --interactive' <<<"$watchdog_canary_function" | cut -d: -f1)"
[[ -n "$watchdog_confirmation_line" && -n "$watchdog_route_recheck_line" &&
    -n "$watchdog_idle_recheck_line" && -n "$watchdog_send_line" &&
    "$watchdog_confirmation_line" -lt "$watchdog_route_recheck_line" &&
    "$watchdog_route_recheck_line" -lt "$watchdog_send_line" &&
    "$watchdog_idle_recheck_line" -lt "$watchdog_send_line" ]] || {
    echo "watchdog alert canary must recheck routing and idle state before sending" >&2
    exit 1
}
completed_account_function="$(sed -n '/^run_completed_account_verification()/,/^}/p' "$control")"
if grep -Eq -- '--handle|verify-provisioned-account[[:space:]]+"\$account_handle"' <<<"$completed_account_function"; then
    echo "completed-account verifier must not place the handle in command arguments" >&2
    exit 1
fi
grep -Fq 'printf '\''%s\n'\'' "$account_handle" |' <<<"$completed_account_function" || {
    echo "completed-account verifier must pass the handle over stdin" >&2
    exit 1
}

python3 "$repo_dir/scripts/validate-production-onboarding-activation.test.py"
python3 "$repo_dir/scripts/verify-production-onboarding-runtime.test.py"
python3 "$repo_dir/scripts/verify-production-application-image.test.py"
bash "$repo_dir/scripts/test-production-application-sha-verification.sh"
bash "$repo_dir/scripts/test-postmark-canary-cleanup.sh"
bash "$repo_dir/scripts/test-watchdog-alert-canary-control.sh"
bash "$repo_dir/scripts/test-production-paused-onboarding-deploy.sh"
bash "$repo_dir/scripts/test-production-status-ancestor-sha.sh"
bash "$repo_dir/scripts/test-verify-provisioned-account-control.sh"
bun test "$repo_dir/scripts/postmark-verification-canary.test.ts"
bun test "$repo_dir/src/lib/auth/pending-registration-watchdog-alert.test.ts"
bun test "$repo_dir/src/lib/auth/pending-registration-completed-account.test.ts"
bun test "$repo_dir/src/lib/data/email.test.ts" "$repo_dir/src/components/forms/signup/pending-email-feedback.test.ts"
bun "$repo_dir/src/lib/auth/pending-registration.test.ts"
bun "$repo_dir/src/lib/auth/pending-registration-recovery.test.ts"
bun "$repo_dir/src/lib/auth/onboarding-preview.test.ts"

verifier_tmp="$(mktemp -d)"
trap 'rm -rf -- "$verifier_tmp"' EXIT
verifier_file="$verifier_tmp/verifier"
verifier="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
printf '%s\n' "$verifier" >"$verifier_file"
chmod 600 "$verifier_file"
[[ "$(python3 "$verifier_validator" "$verifier_file")" == "$verifier" ]]
chmod 644 "$verifier_file"
! python3 "$verifier_validator" "$verifier_file" >/dev/null 2>&1
chmod 600 "$verifier_file"
printf '%s\n%s\n' "$verifier" "$verifier" >"$verifier_file"
! python3 "$verifier_validator" "$verifier_file" >/dev/null 2>&1
printf '%s\n' '0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF' >"$verifier_file"
! python3 "$verifier_validator" "$verifier_file" >/dev/null 2>&1
printf '%s\n' "$verifier" >"$verifier_file"
ln -s "$verifier_file" "$verifier_tmp/link"
! python3 "$verifier_validator" "$verifier_tmp/link" >/dev/null 2>&1

compose_tmp="$verifier_tmp/compose"
mkdir -p "$compose_tmp"
cp "$repo_dir/docker-compose.yml" "$repo_dir/docker-compose.production-ops.yml" \
    "$repo_dir/docker-compose.production-activation.yml" \
    "$repo_dir/docker-compose.production-maintenance.yml" "$compose_tmp/"
fake_sha="2437ad23f850e31f71b3ab544326e0f471eef59d"
fake_deployment="production-onboarding-20261113-2437ad23-01"
cat >"$compose_tmp/.env" <<EOF
CIRCLES_PORT=3001
CIRCLES_NODE_ENV=production
CIRCLES_JWT_SECRET=test-only
MONGODB_URI=mongodb://test-only:test-only@db:27017/circles?authSource=admin
ALTCHA_HMAC_KEY=test-only-independent-value
MONGO_PORT=27017
MONGO_ROOT_USERNAME=test-only
MONGO_ROOT_PASSWORD=test-only
MINIO_PORT=9000
MINIO_ROOT_USERNAME=test-only
MINIO_ROOT_PASSWORD=test-only
CIRCLES_REGISTRY_URL=
POSTMARK_API_TOKEN=test-only
POSTMARK_SENDER_EMAIL=hello@example.invalid
TELEGRAM_BOT_TOKEN=
TELEGRAM_BOT_USERNAME=
TELEGRAM_WEBHOOK_SECRET=
CIRCLES_URL=https://kamooni.org
SYNAPSE_POSTGRES_USERNAME=
SYNAPSE_POSTGRES_PASSWORD=
EOF
cat >"$compose_tmp/activation.env" <<EOF
PENDING_REGISTRATION_TOKEN_HMAC_KEY=0123456789abcdef0123456789abcdeffedcba9876543210fedcba9876543210
REGISTRATION_DEPLOYMENT_ID=$fake_deployment
ONBOARDING_ALERT_EMAIL=onboarding-alerts@kamooni.invalid
EOF
export GIT_SHA="$fake_sha"
export KAMOONI_PRODUCTION_ONBOARDING_ACTIVATION_CONFIRM="AUTHORIZED_PRODUCTION_ONBOARDING_CONTROL"
docker compose --project-name circles --project-directory "$compose_tmp" \
    --env-file "$compose_tmp/.env" -f "$compose_tmp/docker-compose.yml" config --format json \
    >"$compose_tmp/default.json"
docker compose --project-name circles --project-directory "$compose_tmp" \
    --env-file "$compose_tmp/.env" --env-file "$compose_tmp/activation.env" \
    -f "$compose_tmp/docker-compose.yml" -f "$compose_tmp/docker-compose.production-activation.yml" \
    config --format json >"$compose_tmp/activation.json"
docker compose --project-name circles --project-directory "$compose_tmp" \
    --env-file "$compose_tmp/.env" -f "$compose_tmp/docker-compose.yml" \
    -f "$compose_tmp/docker-compose.production-ops.yml" --profile production-onboarding-ops \
    config --format json >"$compose_tmp/ops.json"
docker compose --project-name circles --project-directory "$compose_tmp" \
    --env-file "$compose_tmp/.env" --env-file "$compose_tmp/activation.env" \
    -f "$compose_tmp/docker-compose.yml" -f "$compose_tmp/docker-compose.production-activation.yml" \
    -f "$compose_tmp/docker-compose.production-maintenance.yml" \
    config --format json >"$compose_tmp/activation-maintenance.json"
python3 "$validator" default-compose-json "$compose_tmp/default.json" >/dev/null
python3 "$validator" activation-compose-json "$compose_tmp/activation.json" "$fake_deployment" >/dev/null
python3 "$validator" activation-compose-json "$compose_tmp/activation-maintenance.json" "$fake_deployment" >/dev/null
python3 "$validator" no-published-ports-json "$compose_tmp/activation-maintenance.json" >/dev/null
python3 "$validator" ops-compose-json "$compose_tmp/ops.json" "$fake_sha" >/dev/null

[[ -f "$validator" && -f "$runtime_validator" ]]
echo "production onboarding control safety checks passed"
