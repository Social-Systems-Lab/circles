#!/usr/bin/env bash
# Library for the separate pilot only. No deployment entry point. The migration
# never sources this file, builds the gateway or drains an existing meeting.
pilot_check_inputs() {
    [[ -f "$STAGING_TARGET_APP_DIR/scripts/livekit-local/Dockerfile" && -f "$STAGING_INFRA_APP_DIR/livekit.staging.yaml" ]] ||
        { echo "Target lacks meeting gateway or media configuration." >&2; return 1; }
    python3 - "$STAGING_INFRA_APP_DIR/meeting.keys" "$RENDERED_CONFIG" "$STAGING_INFRA_APP_DIR/scripts/validate-staging-environment.py" <<'PY'
import json, re, runpy, sys
from pathlib import Path
path = Path(sys.argv[1])
if not path.is_file() or path.is_symlink() or path.stat().st_mode & 0o077 or path.stat().st_uid != 1000:
    sys.exit("Staging meeting.keys must be a private regular file owned by UID 1000.")
key = re.fullmatch(r"kamooni-stage: ([a-f0-9]{64})\n?", path.read_text())
model = json.load(open(sys.argv[2]))
env = model["services"]["circles"]["environment"]
valid_bridge = runpy.run_path(sys.argv[3])["valid_meeting_bridge"]
if (not key or key[1] in json.dumps(model) or env.get("KAMOONI_MEETINGS_ENABLED") != "true"
        or not valid_bridge(env.get("KAMOONI_MEETING_BRIDGE", ""))):
    sys.exit("Invalid or reused LiveKit credential.")
PY
}

pilot_require_idle() {
    local running_gateway
    running_gateway="$(compose --profile meetings ps -q meeting-gateway)" ||
        { echo "Cannot confirm the meeting gateway state. Deployment cancelled." >&2; return 1; }
    if [[ -n "$running_gateway" ]]; then
        compose --profile meetings exec -T meeting-gateway node -e '
            fetch("http://127.0.0.1:8080/idle").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))
        ' || { echo "Active meeting or unknown state. Retry after all calls have ended." >&2; return 1; }
    fi
}
