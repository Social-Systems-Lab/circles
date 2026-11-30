#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
[[ -z "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]]
[[ "$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')" == unix://* ]]
daemon="$(docker info --format '{{.Name}}')"
case "$daemon" in
  ""|*kamooni*|*genesis*|*production*|*staging*) exit 1 ;;
esac
container="$(docker run -d --rm --pull never -p 127.0.0.1::27017 \
  --tmpfs /data/db --tmpfs /data/configdb mongo:7.0 --bind_ip_all)"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
port="$(docker port "$container" 27017/tcp)"
[[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
for delay in $(seq 1 30); do
  if docker exec "$container" mongosh --quiet --eval 'quit(db.adminCommand({ping: 1}).ok ? 0 : 1)' >/dev/null 2>&1; then
    OPS01_DISPOSABLE_MONGO_URI="mongodb://$port/?directConnection=true" bun scripts/test-production-release-mongo.ts
    exit
  fi
  sleep 1
done
echo "Disposable MongoDB did not become ready." >&2
exit 1
