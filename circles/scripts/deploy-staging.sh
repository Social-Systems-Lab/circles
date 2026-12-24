#!/usr/bin/env bash
# Deploy a remote branch without switching the staging-infrastructure checkout.
set +x
set -euo pipefail

EXPECTED_INFRA_REPO_DIR="/home/ubuntu/kamooni"
EXPECTED_INFRA_BRANCH="infra/kamooni-staging"
MINIMUM_CHAT_V2_COMMIT="fcbc9e3e9d7895efd7d9fd8a13356da457b60f54"
STAGING_SAFETY_BASELINE_COMMIT="3101d0eb7590f089d625d8bfc8bbace42447b8e0"
PROJECT_NAME="kamooni_staging"
MAINTENANCE_LOCK=/run/lock/kamooni-staging-docker.lock
IMAGE_LEDGER=/home/ubuntu/.local/state/kamooni-staging/verified-images.tsv

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
STAGING_INFRA_APP_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
INFRA_REPO_DIR="$(cd -- "$STAGING_INFRA_APP_DIR/.." && pwd -P)"
STAGING_TARGET_REPO_DIR="$(dirname -- "$INFRA_REPO_DIR")/kamooni-target"
STAGING_TARGET_APP_DIR="$STAGING_TARGET_REPO_DIR/circles"
ENV_FILE="$STAGING_INFRA_APP_DIR/.env.staging"
VALIDATOR="$STAGING_INFRA_APP_DIR/scripts/validate-staging-environment.py"
STAGING_COMPOSE_FILE="$STAGING_INFRA_APP_DIR/docker-compose.staging.yml"
OPS_COMPOSE_FILE="$STAGING_INFRA_APP_DIR/docker-compose.staging-ops.yml"

[[ "$#" -ge 2 && "$#" -le 3 ]] || { echo "Usage: $0 <remote-branch> <expected-commit-sha> [--qualify-restricted-rollback]" >&2; exit 1; }
RELEASE_MODE=deploy
if [[ "$#" == 3 ]]; then
    [[ "$3" == --qualify-restricted-rollback ]] || exit 1
    RELEASE_MODE=qualify
fi
BRANCH="$1"
EXPECTED_DEPLOY_SHA="${2:-}"
if ! git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || [[ "$BRANCH" == refs/* ]]; then
    echo "Error: invalid branch name: $BRANCH" >&2
    exit 1
fi
if [[ ! "$EXPECTED_DEPLOY_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Error: expected commit SHA must be 40 lowercase hexadecimal characters." >&2
    exit 1
fi

# Deployment and Docker maintenance must never inspect or mutate staging concurrently.
exec 9>"$MAINTENANCE_LOCK"
flock -x 9
[[ "$INFRA_REPO_DIR" == "$EXPECTED_INFRA_REPO_DIR" ]] || { echo "Error: staging infrastructure must be at $EXPECTED_INFRA_REPO_DIR." >&2; exit 1; }
[[ "$(git -C "$INFRA_REPO_DIR" rev-parse --show-toplevel 2>/dev/null || true)" == "$INFRA_REPO_DIR" ]] || { echo "Error: invalid infrastructure checkout." >&2; exit 1; }
[[ "$(git -C "$INFRA_REPO_DIR" branch --show-current)" == "$EXPECTED_INFRA_BRANCH" ]] || { echo "Error: infrastructure checkout must remain on $EXPECTED_INFRA_BRANCH." >&2; exit 1; }
if [[ -n "$(git -C "$INFRA_REPO_DIR" status --porcelain --untracked-files=normal)" ]]; then
    echo "Error: refusing to deploy with a dirty infrastructure checkout." >&2
    git -C "$INFRA_REPO_DIR" status --short >&2
    exit 1
fi
for required in "$ENV_FILE" "$VALIDATOR" "$SCRIPT_DIR/staging_release.py" "$SCRIPT_DIR/verify-staging-storage.cjs" "$STAGING_COMPOSE_FILE" "$OPS_COMPOSE_FILE" "$STAGING_INFRA_APP_DIR/scripts/validate-staging-compose.py" "$STAGING_INFRA_APP_DIR/nginx/nginx.staging.conf" "$STAGING_INFRA_APP_DIR/nginx/mailpit-ui.staging.conf"; do
    [[ -f "$required" ]] || { echo "Error: required staging file is missing: $required" >&2; exit 1; }
done

# This happens before Docker, Mongo, migrations, or any service mutation.
python3 "$VALIDATOR" env-file "$ENV_FILE"

# Read-only under the maintenance lock. Never drain, stop or probe a live call.
python3 -B "$SCRIPT_DIR/staging_release.py" window
echo "Fetching origin/$BRANCH without switching the infrastructure checkout..."
git -C "$INFRA_REPO_DIR" fetch --no-tags origin "refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
DEPLOY_SHA="$(git -C "$INFRA_REPO_DIR" rev-parse --verify "refs/remotes/origin/$BRANCH^{commit}")"
if [[ -n "$EXPECTED_DEPLOY_SHA" && "$DEPLOY_SHA" != "$EXPECTED_DEPLOY_SHA" ]]; then
    echo "Error: origin/$BRANCH resolved to $DEPLOY_SHA, expected $EXPECTED_DEPLOY_SHA." >&2
    exit 1
fi
if ! git -C "$INFRA_REPO_DIR" merge-base --is-ancestor "$MINIMUM_CHAT_V2_COMMIT" "$DEPLOY_SHA"; then
    echo "Error: target predates chat read-state V2 compatibility floor $MINIMUM_CHAT_V2_COMMIT." >&2
    exit 1
fi
if ! git -C "$INFRA_REPO_DIR" merge-base --is-ancestor "$STAGING_SAFETY_BASELINE_COMMIT" "$DEPLOY_SHA"; then
    echo "Error: target predates staging application safety baseline $STAGING_SAFETY_BASELINE_COMMIT." >&2
    exit 1
fi

if [[ -e "$STAGING_TARGET_REPO_DIR" ]]; then
    [[ "$(git -C "$STAGING_TARGET_REPO_DIR" rev-parse --show-toplevel 2>/dev/null || true)" == "$STAGING_TARGET_REPO_DIR" ]] || { echo "Error: target path exists but is not a worktree." >&2; exit 1; }
    infra_common="$(git -C "$INFRA_REPO_DIR" rev-parse --path-format=absolute --git-common-dir)"
    target_common="$(git -C "$STAGING_TARGET_REPO_DIR" rev-parse --path-format=absolute --git-common-dir)"
    [[ "$infra_common" == "$target_common" ]] || { echo "Error: target worktree belongs to another repository." >&2; exit 1; }
    target_status="$(git -C "$STAGING_TARGET_REPO_DIR" status --porcelain --untracked-files=all)"
    target_clean_preview="$(git -C "$STAGING_TARGET_REPO_DIR" clean -ndx)"
    if [[ -n "$target_status" || -n "$target_clean_preview" ]]; then
        echo "Error: refusing to replace a target worktree containing tracked, untracked, or ignored content." >&2
        [[ -z "$target_status" ]] || printf '%s\n' "$target_status" >&2
        [[ -z "$target_clean_preview" ]] || printf '%s\n' "$target_clean_preview" >&2
        exit 1
    fi
    git -C "$STAGING_TARGET_REPO_DIR" checkout --detach --force "$DEPLOY_SHA"
else
    git -C "$INFRA_REPO_DIR" worktree add --detach "$STAGING_TARGET_REPO_DIR" "$DEPLOY_SHA"
fi
[[ "$(git -C "$STAGING_TARGET_REPO_DIR" rev-parse HEAD)" == "$DEPLOY_SHA" ]] || { echo "Error: target worktree SHA mismatch." >&2; exit 1; }

for required in docker-compose.yml Dockerfile Dockerfile.registration-ops scripts/migrate-chat-read-state-v2.mongo.js scripts/verify-chat-read-state-v2.mongo.js; do
    [[ -f "$STAGING_TARGET_APP_DIR/$required" ]] || { echo "Error: compatible target lacks $required." >&2; exit 1; }
done

GIT_SHA="$DEPLOY_SHA"
STAGING_IMAGE_TAG="$(git -C "$INFRA_REPO_DIR" rev-parse --short=8 "$DEPLOY_SHA")"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export GIT_SHA STAGING_IMAGE_TAG BUILD_TIME STAGING_INFRA_APP_DIR STAGING_TARGET_APP_DIR
export COMPOSE_PROFILES="" COMPOSE_REMOVE_ORPHANS=false
export STAGING_MINIO_ROOT_FILE=/home/ubuntu/.config/kamooni-staging/minio-root.env

compose() {
    docker compose --project-name "$PROJECT_NAME" --project-directory "$STAGING_TARGET_APP_DIR" \
        --env-file "$ENV_FILE" -f "$STAGING_TARGET_APP_DIR/docker-compose.yml" -f "$STAGING_COMPOSE_FILE" "$@"
}
ops_compose() {
    docker compose --project-name "$PROJECT_NAME" --project-directory "$STAGING_TARGET_APP_DIR" \
        --env-file "$ENV_FILE" -f "$STAGING_TARGET_APP_DIR/docker-compose.yml" -f "$STAGING_COMPOSE_FILE" \
        -f "$OPS_COMPOSE_FILE" "$@"
}

RENDERED_CONFIG="$(mktemp /tmp/kamooni-staging-compose.XXXXXX.json)"
RENDERED_ALL_CONFIG="$(mktemp /tmp/kamooni-staging-compose-all.XXXXXX.json)"
UNVERIFIED=false
PUBLISH_PID=""
PUBLISH_RESULT=""
stop_public_services() {
    echo "Error: $1. Stopping unverified staging nginx, Mailpit UI proxy, and circles; db, minio, and all volumes are preserved." >&2
    local stop_failed=false
    compose stop nginx || stop_failed=true
    compose stop mailpit_ui_proxy || stop_failed=true
    compose stop circles || stop_failed=true
    local remaining
    remaining="$(compose ps --status running -q nginx mailpit_ui_proxy circles 2>/dev/null)" || stop_failed=true
    if [[ "$stop_failed" == true || -n "$remaining" ]]; then
        echo "Error: could not confirm that staging nginx, Mailpit UI proxy, and circles stopped; operator intervention is required." >&2
    else
        echo "Unverified staging nginx, Mailpit UI proxy, and circles are stopped. Staging db, minio, and volumes were preserved." >&2
    fi
}
fail_public_services() {
    echo "Error: $1" >&2
    exit 1  # EXIT guard also handles unexpected shell, filesystem and signal failures.
}
cleanup() {
    local status=$?
    trap - EXIT
    trap '' INT TERM HUP
    set +e
    if [[ -n "$PUBLISH_PID" ]]; then
        kill -TERM "$PUBLISH_PID" 2>/dev/null
        wait "$PUBLISH_PID" 2>/dev/null
    fi
    [[ -z "$PUBLISH_RESULT" ]] || rm -f "$PUBLISH_RESULT"
    if [[ "$UNVERIFIED" == true ]]; then
        stop_public_services "deployment exited before acceptance"
        status=1
    fi
    rm -f "$RENDERED_CONFIG" "$RENDERED_ALL_CONFIG"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
release_gate() {
    local stage="$1"
    shift
    # Always invoked inside a substitution or as a background worker.
    exec python3 -B "$SCRIPT_DIR/staging_release.py" "$stage" "$DEPLOY_SHA" "$RELEASE_MODE" "$RENDERED_CONFIG" "$@"
}
compose config --format json >"$RENDERED_CONFIG"
compose --profile "*" config --format json >"$RENDERED_ALL_CONFIG"
# Validate the actual environment Docker will provide before any service starts.
python3 "$VALIDATOR" compose-json "$RENDERED_CONFIG"
python3 "$STAGING_INFRA_APP_DIR/scripts/validate-staging-compose.py" \
    "$RENDERED_CONFIG" "$RENDERED_ALL_CONFIG" "$PROJECT_NAME" \
    "$STAGING_INFRA_APP_DIR/nginx/nginx.staging.conf" \
    "$STAGING_INFRA_APP_DIR/nginx/mailpit-ui.staging.conf"

ops_compose --profile "*" config --format json | python3 "$STAGING_INFRA_APP_DIR/scripts/validate-staging-compose.py" --minio-ops

if [[ ! -f /etc/letsencrypt/live/staging.kamooni.org/fullchain.pem || ! -f /etc/letsencrypt/live/staging.kamooni.org/privkey.pem ]]; then
    echo "Error: staging-only TLS certificate is missing; complete TLS bootstrap first." >&2
    exit 1
fi

# The gate checks the prior running image, retained tags and signed independent IAM evidence.
unset PREFLIGHT_PIN BUILD_PIN PROBE_PIN
PREFLIGHT_PIN="$(release_gate before)"
[[ "$PREFLIGHT_PIN" =~ ^[a-f0-9]{64}:[a-f0-9]{64}$ ]] || exit 1
readonly PREFLIGHT_PIN
echo "Building exact target $DEPLOY_SHA as kamooni-staging-circles:$STAGING_IMAGE_TAG..."
compose build circles
echo "Building the private registration operator image from exact target $DEPLOY_SHA..."
ops_compose --profile onboarding-ops build registration_ops
BUILT_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "kamooni-staging-circles:$STAGING_IMAGE_TAG")"
BUILD_PIN="$(release_gate built "$BUILT_IMAGE_ID" <<<"$PREFLIGHT_PIN")"
[[ "$BUILD_PIN" =~ ^[a-f0-9]{64}:[a-f0-9]{64}$ && "${BUILD_PIN%%:*}" == "${PREFLIGHT_PIN%%:*}" ]] || exit 1
readonly BUILD_PIN
echo "Stopping staging writers and proxy before readiness and migration checks..."
python3 -B "$SCRIPT_DIR/staging_release.py" window
UNVERIFIED=true
compose stop circles nginx mailpit_ui_proxy
echo "Starting staging Mongo, MinIO, and the internal Mailpit sink..."
compose up -d db minio mailpit

APP_MONGODB_URI="$(python3 - "$RENDERED_CONFIG" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding="utf-8"))["services"]["circles"]["environment"]["MONGODB_URI"])
PY
)"
echo "Waiting up to 60 seconds for authenticated staging Mongo readiness..."
mongo_ready=false
for attempt in $(seq 1 30); do
    if printf '%s\n' "$APP_MONGODB_URI" | compose exec -T db sh -lc 'IFS= read -r MONGODB_URI && export MONGODB_URI && mongosh --nodb --quiet --eval '\''quit(connect(process.env.MONGODB_URI).adminCommand({ping:1}).ok === 1 ? 0 : 1)'\'' >/dev/null 2>&1'; then
        mongo_ready=true; break
    fi
    sleep 2
done
[[ "$mongo_ready" == true ]] || { echo "Error: Mongo readiness timed out; circles and NGINX were not started." >&2; exit 1; }

run_mongo_script() {
    local script_path="$STAGING_TARGET_APP_DIR/$1"
    { printf '%s\n' "$APP_MONGODB_URI"; cat "$script_path"; } | compose exec -T db sh -lc 'IFS= read -r MONGODB_URI || exit 1
      export MONGODB_URI; f="$(mktemp /tmp/circles-mongo-script.XXXXXX.js)" || exit 1
      trap '\''rm -f "$f"'\'' EXIT; chmod 600 "$f"
      printf '\''%s\n'\'' '\''db = connect(process.env.MONGODB_URI);'\'' >"$f"; cat >>"$f"
      mongosh --nodb --quiet --file "$f" >/dev/null 2>&1'
}
get_migration_completion_count() {
    printf '%s\n' "$APP_MONGODB_URI" | compose exec -T db sh -lc 'IFS= read -r MONGODB_URI || exit 1; export MONGODB_URI
      r="$(mongosh --nodb --quiet --eval '\''const d=connect(process.env.MONGODB_URI); d.schemaMigrations.countDocuments({_id:"chat-read-state-v2",status:"complete"})'\'' 2>/dev/null)" || exit 1
      case "$r" in ""|*[!0-9]*) exit 1 ;; *) printf '\''%s\n'\'' "$r" ;; esac'
}
fail_offline() { echo "Error: $1. Staging circles remains stopped." >&2; exit 1; }
COMPLETION_COUNT="$(get_migration_completion_count)" || fail_offline "could not inspect migration status"
if [[ "$COMPLETION_COUNT" == 1 ]]; then
    run_mongo_script scripts/verify-chat-read-state-v2.mongo.js || fail_offline "migration verification failed"
elif [[ "$COMPLETION_COUNT" == 0 ]]; then
    [[ -z "$(compose ps --status running -q circles)" ]] || fail_offline "a circles writer is still running"
    run_mongo_script scripts/migrate-chat-read-state-v2.mongo.js || fail_offline "migration failed"
    run_mongo_script scripts/verify-chat-read-state-v2.mongo.js || fail_offline "migration verification failed"
else
    fail_offline "unexpected migration count $COMPLETION_COUNT"
fi

compose up -d --no-build --no-deps --force-recreate circles || fail_public_services "circles startup failed"
DEPLOY_CONTAINER_ID="$(compose ps -q circles)" || fail_public_services "could not resolve the new circles container"
[[ -n "$DEPLOY_CONTAINER_ID" ]] || fail_public_services "new circles container is missing"
APP_WEBNET_IP="$(docker inspect --format "{{with index .NetworkSettings.Networks \"${PROJECT_NAME}_webnet\"}}{{.IPAddress}}{{end}}" "$DEPLOY_CONTAINER_ID")" \
    || fail_public_services "could not inspect the new circles web network address"
[[ "$APP_WEBNET_IP" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || fail_public_services "new circles web network address is missing or invalid"

echo "Waiting up to 60 seconds for circles on its NGINX-shared network..."
app_ready=false
for attempt in $(seq 1 30); do
    if docker exec "$DEPLOY_CONTAINER_ID" node -e '
const [url, expectedSha] = process.argv.slice(1);
fetch(url)
  .then((response) => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)))
  .then((body) => process.exit(body.gitSha === expectedSha ? 0 : 1))
  .catch(() => process.exit(1));
' "http://$APP_WEBNET_IP:3000/api/version" "$DEPLOY_SHA"; then
        app_ready=true
        break
    fi
    sleep 2
done
[[ "$app_ready" == true ]] || fail_public_services "circles did not serve the exact target on its NGINX-shared network"

compose up -d --no-deps db minio mailpit mailpit_ui_proxy || fail_public_services "supporting services startup failed"
compose up -d --no-deps --force-recreate nginx || fail_public_services "NGINX startup failed"
VERSION_URL="https://staging.kamooni.org/api/version"
VERSION_OUTPUT=""
for attempt in $(seq 1 30); do
    if VERSION_OUTPUT="$(curl --max-time 10 -fsS "$VERSION_URL" 2>/dev/null)" && printf '%s' "$VERSION_OUTPUT" | python3 -c '
import json, sys
try: raise SystemExit(0 if json.load(sys.stdin).get("gitSha") == sys.argv[1] else 1)
except (ValueError, TypeError, AttributeError): raise SystemExit(1)
' "$DEPLOY_SHA"; then
        echo "Version check passed for exact target $DEPLOY_SHA."
        DEPLOY_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "kamooni-staging-circles:$STAGING_IMAGE_TAG")" || fail_public_services "could not resolve the verified deployment image"
        [[ "$DEPLOY_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]] || fail_public_services "verified deployment returned an invalid image ID"
        DEPLOY_CONTAINER_ID="$(compose ps -q circles)" || fail_public_services "could not resolve the verified deployment container"
        [[ -n "$DEPLOY_CONTAINER_ID" ]] || fail_public_services "verified deployment container is missing"
        DEPLOY_CONTAINER_IMAGE_ID="$(docker inspect --format '{{.Image}}' "$DEPLOY_CONTAINER_ID")" || fail_public_services "could not inspect the verified deployment container"
        [[ "$DEPLOY_CONTAINER_IMAGE_ID" == "$DEPLOY_IMAGE_ID" ]] || fail_public_services "running container does not use the verified deployment image"
        [[ "$DEPLOY_IMAGE_ID" == "$BUILT_IMAGE_ID" ]] || fail_public_services "candidate tag changed"
        # A pending stop must reach the EXIT trap before authorizing publication.
        for route in /meet /meet/new /meet-api /meet-api/ready /dev/meeting/identity; do
            code="$(curl -q --noproxy '*' --max-time 5 -sS -o /dev/null -w '%{http_code}' \
                --resolve staging.kamooni.org:443:127.0.0.1 "https://staging.kamooni.org$route")" \
                || fail_public_services "meeting ingress check failed"
            [[ "$code" == 404 ]] || fail_public_services "unexpected meeting ingress"
        done
        PROBE_PIN="$(release_gate accept "$BUILT_IMAGE_ID" "$DEPLOY_CONTAINER_ID" <<<"$BUILD_PIN")" \
            || fail_public_services "storage functionality or anonymous-denial verification failed"
        [[ "$PROBE_PIN" =~ ^[a-f0-9]{64}:[a-f0-9]{64}$ && "${PROBE_PIN%%:*}" == "${PREFLIGHT_PIN%%:*}" ]] \
            || fail_public_services "unconfirmed probe evidence"
        readonly PROBE_PIN
        # Bash defers traps during a foreground command. An interruptible wait lets
        # cleanup terminate the publisher while final runtime checks are in progress.
        PUBLISH_RESULT="$(mktemp /tmp/kamooni-gate.XXXXXX)"
        release_gate publish "$BUILT_IMAGE_ID" "$DEPLOY_CONTAINER_ID" <<<"$PROBE_PIN" >"$PUBLISH_RESULT" &
        PUBLISH_PID=$!
        wait "$PUBLISH_PID" || fail_public_services "could not publish verified deployment"
        PUBLISH_PID=""
        ACCEPTED_DIGEST="$(cat "$PUBLISH_RESULT")"
        [[ "$ACCEPTED_DIGEST" == "${PREFLIGHT_PIN%%:*}" ]] || fail_public_services "unconfirmed release evidence"
        UNVERIFIED=false
        echo "Recorded verified deployment in $IMAGE_LEDGER."
        exit 0
    fi
    sleep 2
done
fail_public_services "version verification failed (curl error, malformed JSON, missing gitSha, or SHA mismatch)"
