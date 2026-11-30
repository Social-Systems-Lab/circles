#!/usr/bin/env bash
# Reads the existing backup configuration and Restic repository. No backup or restore is started.
set +x
set -euo pipefail
export LC_ALL=C

[[ "$#" -eq 1 && "$EUID" -eq 0 && "$(hostname -s)" == kamooniorg ]] || exit 1
layout="$1"
conf=/root/kamooni-backup-config
installed=/usr/local/sbin/kamooni-backup
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
[[ ! -L "$conf" && "$(stat -c '%u:%a:%F' "$conf")" == 0:700:directory ]] || exit 1
for file in "$conf"/{backup.conf,mongo.yaml,restic.env,restic.pass}; do
  [[ ! -L "$file" && -s "$file" && "$(stat -c '%u:%a:%F' "$file")" =~ ^0:(400|600):regular\ file$ ]] || exit 1
done
[[ ! -L "$installed" && "$(stat -c '%u:%a:%F' "$installed")" == "0:755:regular file" ]] || exit 1
cmp -s "$installed" "$script_dir/kamooni-backup/kamooni-backup.sh" || exit 1

filesystems="$(python3 -I - "$layout" <<'PY'
import json
import subprocess
import sys

layout = json.loads(sys.argv[1])
sources = sorted({mount[2] for mounts, _ in layout for mount in mounts})
filesystems = [
    json.loads(subprocess.check_output(
        ["findmnt", "--json", "--target", source, "--output", "TARGET,SOURCE,FSTYPE,UUID"],
        timeout=5,
    ))
    for source in sources
]
print(json.dumps(filesystems, sort_keys=True))
PY
)" || exit 1

unset RESTIC_REPOSITORY RESTIC_REPOSITORY_FILE RESTIC_PASSWORD RESTIC_PASSWORD_COMMAND RESTIC_PASSWORD_FILE
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
set -a
# shellcheck source=/dev/null
source "$conf/restic.env" >/dev/null 2>&1
set +a
[[ "${RESTIC_REPOSITORY:-}" == s3:* && -n "${AWS_ACCESS_KEY_ID:-}" && -n "${AWS_SECRET_ACCESS_KEY:-}" ]] || exit 1
export RESTIC_PASSWORD_FILE="$conf/restic.pass"
repository_id="$(timeout 60s restic --no-cache --no-lock cat config 2>/dev/null |
  python3 -c 'import json,re,sys; value=json.load(sys.stdin)["id"]; assert re.fullmatch("[a-f0-9]{64}", value); print(value)' 2>/dev/null)"
fingerprint="$(
  {
    printf '%s\n' "$layout" "$filesystems" "$repository_id"
    sha256sum "$installed" "$conf/backup.conf" "$conf/mongo.yaml"
    systemctl cat kamooni-backup.service kamooni-backup.timer
  } | sha256sum | cut -d ' ' -f 1
)"
snapshot_id="$(timeout 60s restic --no-cache --no-lock snapshots --host kamooni --json 2>/dev/null |
  python3 -I "$script_dir/verify-production-release.py" snapshot)"
printf '%s %s\n' "$fingerprint" "$snapshot_id"
