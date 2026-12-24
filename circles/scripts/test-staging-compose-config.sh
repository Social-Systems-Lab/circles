#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kamooni-staging-compose.XXXXXX")"
trap 'rm -rf -- "$TEMP_DIR"' EXIT

TARGET_DIR="${1:-${STAGING_TEST_TARGET:-$APP_DIR}}"
export STAGING_MINIO_ROOT_FILE="$TEMP_DIR/minio-root.env"
mkdir -p "$TEMP_DIR/nginx"
cp "$APP_DIR/.env.staging.example" "$TEMP_DIR/.env.staging"
cp "$APP_DIR/docker-compose.staging.yml" "$TEMP_DIR/docker-compose.staging.yml"
cp "$APP_DIR/docker-compose.staging-activation.yml" "$TEMP_DIR/docker-compose.staging-activation.yml"
cp "$APP_DIR/docker-compose.staging-ops.yml" "$TEMP_DIR/docker-compose.staging-ops.yml"
cp "$APP_DIR/nginx/nginx.staging.conf" "$TEMP_DIR/nginx/nginx.staging.conf"
cp "$APP_DIR/nginx/mailpit-ui.staging.conf" "$TEMP_DIR/nginx/mailpit-ui.staging.conf"

# The validator intentionally rejects placeholders. Generate disposable,
# process-local test values so this check never reads a real environment file.
python3 - "$TEMP_DIR/.env.staging" <<'PY'
import secrets
import sys
from pathlib import Path

path = Path(sys.argv[1])
path.chmod(0o600)
root = path.with_name("minio-root.env")
root.write_text(f"MINIO_ROOT_USER={secrets.token_hex(8)}\nMINIO_ROOT_PASSWORD={secrets.token_hex(32)}\n")
root.chmod(0o600)
values = {
    "MONGO_ROOT_USERNAME": secrets.token_hex(8),
    "MONGO_ROOT_PASSWORD": secrets.token_hex(32),
    "MINIO_ROOT_USERNAME": secrets.token_hex(8),
    "MINIO_ROOT_PASSWORD": secrets.token_hex(32),
    "CIRCLES_JWT_SECRET": secrets.token_hex(32),
    "CRON_SECRET": secrets.token_hex(32),
    "ALTCHA_HMAC_KEY": secrets.token_hex(32),
    "TELEGRAM_WEBHOOK_SECRET": secrets.token_hex(32),
}
values["MONGODB_URI"] = (
    f"mongodb://{values['MONGO_ROOT_USERNAME']}:{values['MONGO_ROOT_PASSWORD']}"
    "@db:27017/circles?authSource=admin"
)
lines = []
for line in path.read_text(encoding="utf-8").splitlines():
    key, separator, _ = line.partition("=")
    # Existing staging environments predate these keys. The Compose override
    # must supply the fail-closed values without requiring a live env-file edit.
    if key in {"PENDING_REGISTRATION_ENABLED", "PENDING_REGISTRATION_JOURNEY_READY"}:
        continue
    lines.append(f"{key}={values[key]}" if separator and key in values else line)
path.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY

cat >"$TEMP_DIR/.env.staging.activation" <<'EOF'
PENDING_REGISTRATION_TOKEN_HMAC_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdea
REGISTRATION_DEPLOYMENT_ID=staging-onboarding-20261105-compose01
EOF
chmod 600 "$TEMP_DIR/.env.staging.activation"

python3 "$APP_DIR/scripts/validate-staging-environment.py" env-file "$TEMP_DIR/.env.staging"

export REPOSITORY_BACKEND_ENABLED=true REPOSITORY_MAINTENANCE_ENABLED=true
echo 'REPOSITORY_BACKEND_ENABLED=true' >>"$TEMP_DIR/.env.staging"
echo 'REPOSITORY_MAINTENANCE_ENABLED=true' >>"$TEMP_DIR/.env.staging"
export STAGING_INFRA_APP_DIR="$TEMP_DIR"
export STAGING_TARGET_APP_DIR="$TARGET_DIR"
export STAGING_IMAGE_TAG=compose-validation
export GIT_SHA=compose-validation
export BUILD_TIME=compose-validation
export KAMOONI_STAGING_ACTIVATION_CONFIRM=AUTHORIZED_STAGING_ONBOARDING_CONTROL

docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" \
    -f "$TARGET_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    config --format json >"$TEMP_DIR/default.json"

docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" \
    -f "$TARGET_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    --profile "*" config --format json >"$TEMP_DIR/all.json"

python3 "$APP_DIR/scripts/validate-staging-environment.py" compose-json "$TEMP_DIR/default.json"
python3 "$APP_DIR/scripts/validate-staging-compose.py" \
    "$TEMP_DIR/default.json" "$TEMP_DIR/all.json" kamooni_staging \
    "$TEMP_DIR/nginx/nginx.staging.conf" "$TEMP_DIR/nginx/mailpit-ui.staging.conf"

docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" --env-file "$TEMP_DIR/.env.staging.activation" \
    -f "$TARGET_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    -f "$TEMP_DIR/docker-compose.staging-activation.yml" \
    config --format json >"$TEMP_DIR/activation.json"

docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" --env-file "$TEMP_DIR/.env.staging.activation" \
    -f "$TARGET_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    -f "$TEMP_DIR/docker-compose.staging-activation.yml" \
    --profile "*" config --format json >"$TEMP_DIR/activation-all.json"

python3 "$APP_DIR/scripts/validate-staging-activation.py" env-file "$TEMP_DIR/.env.staging.activation"
python3 "$APP_DIR/scripts/validate-staging-activation.py" compose-json "$TEMP_DIR/activation.json"
python3 "$APP_DIR/scripts/validate-staging-compose.py" \
    "$TEMP_DIR/activation.json" "$TEMP_DIR/activation-all.json" kamooni_staging \
    "$TEMP_DIR/nginx/nginx.staging.conf" "$TEMP_DIR/nginx/mailpit-ui.staging.conf" activation

docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" -f "$TARGET_DIR/docker-compose.yml" \
    -f "$TEMP_DIR/docker-compose.staging.yml" -f "$TEMP_DIR/docker-compose.staging-ops.yml" \
    --profile "*" config --format json >"$TEMP_DIR/ops.json"

python3 "$APP_DIR/scripts/validate-staging-compose.py" --minio-ops <"$TEMP_DIR/ops.json"
docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" --env-file "$TEMP_DIR/.env.staging.activation" \
    -f "$TARGET_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    -f "$TEMP_DIR/docker-compose.staging-ops.yml" --profile "*" config --format json |
    python3 "$APP_DIR/scripts/validate-staging-compose.py" --minio-ops

python3 - "$TEMP_DIR/ops.json" <<'PY'
import json, sys
config = json.load(open(sys.argv[1], encoding="utf-8"))
service = config["services"]["registration_ops"]
assert not service.get("ports")
assert service.get("read_only") is True
assert service.get("cap_drop") == ["ALL"]
assert service.get("security_opt") == ["no-new-privileges:true"]
assert set(service.get("networks", {})) == {"webnet"}
mounts = service.get("volumes", [])
assert len(mounts) == 1 and mounts[0]["source"] == "circles_users" and mounts[0]["target"] == "/circles/users" and mounts[0]["read_only"] is True
assert "REGISTRATION_ROUTING_OPERATOR_TOKEN" not in service.get("environment", {})
assert "KAMOONI_MEETING_BRIDGE" not in service.get("environment", {})
PY

# Compose substitutes the shell URI into the operator only. Reject before any container starts.
MONGODB_URI=mongodb://foreign.invalid:27017/other docker compose --project-name kamooni_staging \
    --project-directory "$TARGET_DIR" --env-file "$TEMP_DIR/.env.staging" \
    -f "$TARGET_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    -f "$TEMP_DIR/docker-compose.staging-ops.yml" --profile "*" config --format json >"$TEMP_DIR/drift.json"
if python3 "$APP_DIR/scripts/validate-staging-compose.py" --minio-ops <"$TEMP_DIR/drift.json" 2>/dev/null; then
    echo "Registration operator accepted an inherited foreign database" >&2
    exit 1
fi

# Exercise the actual validator with hostile environment and file inputs.
for setting in KAMOONI_MEETINGS_ENABLED=true KAMOONI_MEETING_BRIDGE=synthetic KAMOONI_MAP_MEETING=site COMPOSE_PROFILES=meetings 'COMPOSE_PROFILES=*' COMPOSE_PROFILES=cron COMPOSE_REMOVE_ORPHANS=true COMPOSE_REMOVE_ORPHANS=1; do
    if env "$setting" python3 "$APP_DIR/scripts/validate-staging-environment.py" env-file "$TEMP_DIR/.env.staging" >/dev/null 2>&1; then
        echo "Accepted hostile host override" >&2
        exit 1
    fi
    grep -v "^${setting%%=*}=" "$TEMP_DIR/.env.staging" >"$TEMP_DIR/bad.env"
    echo "$setting" >>"$TEMP_DIR/bad.env"
    if python3 "$APP_DIR/scripts/validate-staging-environment.py" env-file "$TEMP_DIR/bad.env" >/dev/null 2>&1; then
        echo "Accepted hostile env file" >&2
        exit 1
    fi
done

# Even a direct profile request cannot select either service from the migration files.
COMPOSE_PROFILES=meetings KAMOONI_MEETINGS_ENABLED=true KAMOONI_MEETING_BRIDGE=synthetic \
    docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" -f "$TARGET_DIR/docker-compose.yml" \
    -f "$TEMP_DIR/docker-compose.staging.yml" config --format json >"$TEMP_DIR/inherited.json"
python3 - "$TEMP_DIR" <<'PY'
import json, sys
from pathlib import Path
for name in ("default", "all", "inherited", "activation", "activation-all", "ops"):
    model = json.loads((Path(sys.argv[1]) / (name + ".json")).read_text())
    services = model["services"]
    assert not {"meeting-rtc", "meeting-gateway"} & services.keys()
    assert "meeting_media" not in model["networks"]
    assert not any(str(p["published"]) in {"7880","7881","7882","8080"}
                   for s in services.values() for p in s.get("ports", []))
    env = services["circles"]["environment"]
    assert env["KAMOONI_MEETINGS_ENABLED"] == "false" and env["KAMOONI_MEETING_BRIDGE"] == ""
    assert env["REPOSITORY_BACKEND_ENABLED"] == env["REPOSITORY_MAINTENANCE_ENABLED"] == "false"
    if name in ("all", "activation-all", "ops"):  # These three renders explicitly request every profile.
        assert services["cron"]["profiles"] == ["cron"]
    else:
        assert "cron" not in services
print("Migration profile and environment isolation passed.")
PY

docker compose --project-name kamooni_staging --project-directory "$TARGET_DIR" \
    --env-file "$TEMP_DIR/.env.staging" -f "$TARGET_DIR/docker-compose.yml" \
    -f "$TEMP_DIR/docker-compose.staging.yml" -f "$APP_DIR/docker-compose.staging-meetings.yml" \
    --profile "*" config --format json >"$TEMP_DIR/pilot.json"

# Test the real profile with throwaway credentials, without starting or binding services.
python3 -B - "$TEMP_DIR" "$APP_DIR" <<'PY'
import importlib.util
import json
import secrets
import sys
from pathlib import Path

root, app = map(Path, sys.argv[1:])
cfg = json.loads((root / "default.json").read_text())
all_cfg = json.loads((root / "pilot.json").read_text())
loader = importlib.util.spec_from_file_location("check", app / "scripts/validate-staging-compose.py")
module = importlib.util.module_from_spec(loader)
loader.loader.exec_module(module)
def errors():
    return module.pilot_errors(all_cfg)
assert module.minio_errors(all_cfg), "pilot must never qualify for migration"
assert "meeting-rtc" not in cfg["services"] and "meeting-gateway" not in cfg["services"]
gateway = all_cfg["services"]["meeting-gateway"]
rtc = all_cfg["services"]["meeting-rtc"]
secret = secrets.token_hex(32)
for service in (cfg["services"]["circles"], all_cfg["services"]["circles"], gateway):
    service["environment"].update(KAMOONI_MEETINGS_ENABLED="true", KAMOONI_MEETING_BRIDGE=secret)
assert not errors(), errors()
for motif in ("a", "ab", "abcd", "12345678", "0123456789abcdef"):
    weak = motif * (64 // len(motif))
    for service in (all_cfg["services"]["circles"], gateway):
        service["environment"]["KAMOONI_MEETING_BRIDGE"] = weak
    assert "missing, invalid or weak bridge secret" in errors()
for service in (all_cfg["services"]["circles"], gateway):
    service["environment"]["KAMOONI_MEETING_BRIDGE"] = secret
assert not errors(), errors()
gateway["environment"]["KAMOONI_MEETING_BRIDGE"] = secrets.token_hex(32)
assert errors()
gateway["environment"]["KAMOONI_MEETING_BRIDGE"] = secret
all_cfg["services"]["nginx"].setdefault("environment", {})["KAMOONI_MEETING_BRIDGE"] = secret
assert errors()
all_cfg["services"]["nginx"]["environment"]["KAMOONI_MEETING_BRIDGE"] = ""
assert not errors()
rtc["ports"].append({"published":"7880","protocol":"tcp","target":7880})
assert errors()
rtc["ports"].pop()
rtc["volumes"][0]["read_only"] = False
assert errors()
rtc["volumes"][0]["read_only"] = True
assert not errors()
gateway["environment"]["KAMOONI_MEETING_BRIDGE"] = cfg["services"]["minio"]["environment"]["MINIO_ROOT_PASSWORD"]
assert errors()
gateway["environment"]["KAMOONI_MEETING_BRIDGE"] = secret
gateway["ports"] = [{"published":"8080","protocol":"tcp","target":8080}]
assert errors()
print("Meeting profile checks passed.")
PY

# Optional local Docker reproduction. Run only on the selected Unix-socket daemon.
if [[ "${STAGING_TEST_ORPHANS:-}" == 1 ]]; then
    test "$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}' | cut -d: -f1)" = unix
    docker image inspect nginx:1.28-alpine >/dev/null
    PROJECT_NAME="orphan-fixture-$(python3 -c 'import secrets; print(secrets.token_hex(8))')"
    ENV_FILE="$TEMP_DIR/.env.staging"
    STAGING_COMPOSE_FILE="$TEMP_DIR/docker-compose.staging.yml"
    cat >"$TEMP_DIR/safe.yml" <<'YAML'
services:
  mailpit:
    image: nginx:1.28-alpine
    entrypoint: ["/bin/true"]
    networks: !reset []
    network_mode: none
YAML
    remove_fixture() {
        local id
        while IFS= read -r id; do
            if [[ -n "$id" ]]; then docker rm -f "$id" >/dev/null; fi
        done < <(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME")
        rm -rf -- "$TEMP_DIR"
    }
    trap remove_fixture EXIT

    # Load only the actual Compose wrapper and export used by the deployment.
    eval "$(sed -n '/^compose() {$/,/^}$/p' "$APP_DIR/scripts/deploy-staging.sh")"
    protect="$(grep -Fx 'export COMPOSE_PROFILES="" COMPOSE_REMOVE_ORPHANS=false' "$APP_DIR/scripts/deploy-staging.sh")"
    cat >"$TEMP_DIR/seed.yml" <<'YAML'
services:
  meeting-gateway:
    image: nginx:1.28-alpine
    network_mode: none
    entrypoint: ["/bin/true"]
  meeting-rtc:
    image: nginx:1.28-alpine
    network_mode: none
    entrypoint: ["/bin/true"]
YAML
    COMPOSE_REMOVE_ORPHANS=false docker compose -p "$PROJECT_NAME" -f "$TEMP_DIR/seed.yml" up -d --pull never
    for service in meeting-gateway meeting-rtc; do
        id="$(docker compose -p "$PROJECT_NAME" -f "$TEMP_DIR/seed.yml" ps -a -q "$service")"
        docker wait "$id" >/dev/null
        [[ "$(docker inspect --format '{{.State.Status}}' "$id")" == exited ]]
        printf '%s\n' "$id" >>"$TEMP_DIR/meetings.ids"
    done
    cp "$ENV_FILE" "$TEMP_DIR/hostile.env"
    printf '\nCOMPOSE_REMOVE_ORPHANS=true\n' >>"$TEMP_DIR/hostile.env"
    if COMPOSE_REMOVE_ORPHANS=true python3 "$APP_DIR/scripts/validate-staging-environment.py" env-file "$ENV_FILE" >/dev/null 2>&1; then
        echo "Unsafe inherited orphan override passed preflight" >&2
        exit 1
    fi
    if COMPOSE_REMOVE_ORPHANS=false python3 "$APP_DIR/scripts/validate-staging-environment.py" env-file "$TEMP_DIR/hostile.env" >/dev/null 2>&1; then
        echo "Unsafe protected-file orphan override passed preflight" >&2
        exit 1
    fi
    export COMPOSE_REMOVE_ORPHANS=true
    ENV_FILE="$TEMP_DIR/hostile.env"
    # Defense in depth: the rollout's forced export wins even when both override sources are hostile.
    eval "$protect"
    compose -f "$TEMP_DIR/safe.yml" up -d --no-deps --no-build --pull never --force-recreate mailpit
    while IFS= read -r id; do
        [[ "$(docker inspect --format '{{.State.Status}}' "$id")" == exited ]]
    done <"$TEMP_DIR/meetings.ids"

    # Positive control targets the same disposable project only.
    COMPOSE_REMOVE_ORPHANS=true compose -f "$TEMP_DIR/safe.yml" up -d --no-deps --no-build --pull never --force-recreate mailpit
    while IFS= read -r id; do
        if docker inspect "$id" >/dev/null 2>&1; then echo "Orphan removal control did not reproduce" >&2; exit 1; fi
    done <"$TEMP_DIR/meetings.ids"
    echo "Stopped meeting containers preserved with forced false. Unprotected removal reproduced."
fi
