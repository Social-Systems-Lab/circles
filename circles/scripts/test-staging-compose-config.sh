#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kamooni-staging-compose.XXXXXX")"
trap 'rm -rf -- "$TEMP_DIR"' EXIT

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
values = {
    "KAMOONI_MEETING_BRIDGE": secrets.token_hex(32),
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

export STAGING_INFRA_APP_DIR="$TEMP_DIR"
# Optionally render the actual app checkout against this infrastructure branch.
export STAGING_TARGET_APP_DIR="${1:-$APP_DIR}"
export STAGING_IMAGE_TAG=compose-validation
export GIT_SHA=compose-validation
export BUILD_TIME=compose-validation
export KAMOONI_STAGING_ACTIVATION_CONFIRM=AUTHORIZED_STAGING_ONBOARDING_CONTROL

docker compose --project-name kamooni_staging --project-directory "$STAGING_TARGET_APP_DIR" \
    --env-file "$TEMP_DIR/.env.staging" \
    -f "$STAGING_TARGET_APP_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    config --format json >"$TEMP_DIR/default.json"

docker compose --project-name kamooni_staging --project-directory "$STAGING_TARGET_APP_DIR" \
    --env-file "$TEMP_DIR/.env.staging" \
    -f "$STAGING_TARGET_APP_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    --profile "*" config --format json >"$TEMP_DIR/all.json"

python3 "$APP_DIR/scripts/validate-staging-environment.py" compose-json "$TEMP_DIR/default.json"
python3 "$APP_DIR/scripts/validate-staging-compose.py" \
    "$TEMP_DIR/default.json" "$TEMP_DIR/all.json" kamooni_staging \
    "$TEMP_DIR/nginx/nginx.staging.conf" "$TEMP_DIR/nginx/mailpit-ui.staging.conf"

docker compose --project-name kamooni_staging --project-directory "$STAGING_TARGET_APP_DIR" \
    --env-file "$TEMP_DIR/.env.staging" --env-file "$TEMP_DIR/.env.staging.activation" \
    -f "$STAGING_TARGET_APP_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    -f "$TEMP_DIR/docker-compose.staging-activation.yml" \
    config --format json >"$TEMP_DIR/activation.json"

docker compose --project-name kamooni_staging --project-directory "$STAGING_TARGET_APP_DIR" \
    --env-file "$TEMP_DIR/.env.staging" --env-file "$TEMP_DIR/.env.staging.activation" \
    -f "$STAGING_TARGET_APP_DIR/docker-compose.yml" -f "$TEMP_DIR/docker-compose.staging.yml" \
    -f "$TEMP_DIR/docker-compose.staging-activation.yml" \
    --profile "*" config --format json >"$TEMP_DIR/activation-all.json"

python3 "$APP_DIR/scripts/validate-staging-activation.py" env-file "$TEMP_DIR/.env.staging.activation"
python3 "$APP_DIR/scripts/validate-staging-activation.py" compose-json "$TEMP_DIR/activation.json"
python3 "$APP_DIR/scripts/validate-staging-compose.py" \
    "$TEMP_DIR/activation.json" "$TEMP_DIR/activation-all.json" kamooni_staging \
    "$TEMP_DIR/nginx/nginx.staging.conf" "$TEMP_DIR/nginx/mailpit-ui.staging.conf" activation

docker compose --project-name kamooni_staging --project-directory "$STAGING_TARGET_APP_DIR" \
    --env-file "$TEMP_DIR/.env.staging" -f "$STAGING_TARGET_APP_DIR/docker-compose.yml" \
    -f "$TEMP_DIR/docker-compose.staging.yml" -f "$TEMP_DIR/docker-compose.staging-ops.yml" \
    --profile onboarding-ops config --format json >"$TEMP_DIR/ops.json"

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
assert not service.get("environment", {}).get("KAMOONI_MEETING_BRIDGE")
PY

# Test the real profile with throwaway credentials, without starting or binding services.
python3 -B - "$TEMP_DIR" "$APP_DIR" <<'PY'
import importlib.util
import json
import secrets
import sys
from pathlib import Path

root, app = map(Path, sys.argv[1:])
cfg = json.loads((root / "default.json").read_text())
all_cfg = json.loads((root / "all.json").read_text())
loader = importlib.util.spec_from_file_location("check", app / "scripts/validate-staging-compose.py")
module = importlib.util.module_from_spec(loader)
loader.loader.exec_module(module)
def errors():
    return module.validate(cfg, all_cfg, "kamooni_staging",
        (root / "nginx/nginx.staging.conf").read_text(), (root / "nginx/mailpit-ui.staging.conf").read_text())
assert "meeting-rtc" not in cfg["services"] and "meeting-gateway" not in cfg["services"]
gateway = all_cfg["services"]["meeting-gateway"]
rtc = all_cfg["services"]["meeting-rtc"]
secret = secrets.token_hex(32)
for service in (cfg["services"]["circles"], all_cfg["services"]["circles"], gateway):
    service["environment"].update(KAMOONI_MEETINGS_ENABLED="true", KAMOONI_MEETING_BRIDGE=secret)
assert not errors(), errors()
gateway["environment"]["KAMOONI_MEETING_BRIDGE"] = secrets.token_hex(32)
assert errors()
gateway["environment"]["KAMOONI_MEETING_BRIDGE"] = secret
all_cfg["services"]["nginx"]["environment"]["KAMOONI_MEETING_BRIDGE"] = secret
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
gateway["ports"] = [{"published":"8080","protocol":"tcp","target":8080}]
assert errors()
print("Meeting profile checks passed.")
PY
