#!/usr/bin/env bash
# Independent review required before any invocation on production.
set +x
set -euo pipefail
export LC_ALL=C
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ "$#" -eq 1 && "$1" =~ ^[a-f0-9]{40}$ ]] || fail 'Provide the approved serving full SHA.'
[[ "$EUID" -eq 0 && "$(hostname -s)" == kamooniorg ]] || fail 'This probe requires the production host.'
[[ -z "${DOCKER_CONTEXT:-}" && -z "${DOCKER_HOST:-}" ]] || fail 'Ambient Docker targeting is forbidden.'
[[ "$(docker context show)" == default &&
   "$(docker context inspect default --format '{{.Endpoints.docker.Host}}')" == unix:///var/run/docker.sock &&
   "$(docker info --format '{{.Name}}' | cut -d . -f 1)" == kamooniorg ]] ||
  fail 'The local production Docker daemon could not be verified.'

scripts="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
(
    cd "$scripts"
    sha256sum --check --status <<'SUMS'
524ff540172e9ecef89dff26e6b6291c3d37d96b0994ba3400105a47e255846c  production-release-recovery.sh
9d7b05303cea3e79f1bf8a7fc4c67700651dee5767c063196d8ebcaa7dfb7d16  verify-production-release.py
b84043533ed87b166ab0d39c6fa8922252770d6b492a44dc5b1cd43cb56ee76d  kamooni-backup/kamooni-backup.sh
SUMS
) || fail 'Pinned OPS01 helper checksums did not match.'

# Open the existing lock read-only. A shared lock excludes production deploys
# and the probe never creates or truncates the lock file.
exec 9</run/lock/circles-production-docker.lock
flock -s -w 30 9 || fail 'Could not obtain a consistent read of production.'
ids=()
for service in circles db minio; do
    id="$(docker ps --no-trunc --filter label=com.docker.compose.project=circles \
      --filter "label=com.docker.compose.service=$service" --format '{{.ID}}')" ||
        fail 'Could not inspect production service identity.'
    [[ "$id" =~ ^[a-f0-9]{64}$ ]] || fail 'Expected exactly one running container for each production service.'
    ids+=("$id")
done
serving_sha="$(docker exec "${ids[0]}" sed -n 's/^gitSha=//p' /app/VERSION)"
[[ "$serving_sha" == "$1" ]] || fail 'Serving container SHA differs from the approved expected SHA.'
public_sha="$(curl -q -fsS --proto '=https' --noproxy kamooni.org --connect-timeout 5 --max-time 10 \
    https://kamooni.org/api/version | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["gitSha"])')"
[[ "$public_sha" == "$serving_sha" ]] || fail 'Public and container SHAs disagree.'
layout="$(docker inspect "${ids[@]}" | python3 -I "$scripts/verify-production-release.py" storage)"
record="$(bash "$scripts/production-release-recovery.sh" "$layout")" ||
  fail 'The existing backup/fingerprint verifier could not confirm a current eligible snapshot.'
[[ "$record" =~ ^([a-f0-9]{64})[[:space:]]([a-f0-9]{64})$ ]] || fail 'Invalid fingerprint verifier output.'
printf '{"serving_sha":"%s","recovery_fingerprint":"%s","snapshot_id":"%s","observed_at":"%s"}\n' \
    "$serving_sha" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$(date -u +%FT%TZ)"
