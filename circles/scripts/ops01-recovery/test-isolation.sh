#!/usr/bin/env bash
# For the GitHub-hosted synthetic workflow only. No credentials or restore inputs.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || exit 1
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
image="ops01-synthetic-browser:ci"
anchor="ops01-synthetic-anchor"
tripwire="ops01-synthetic-tripwire"
cleanup() { docker rm -f "$anchor" "$tripwire" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker build -f Dockerfile.browser -t "$image" .
docker run -d --pull never --name "$tripwire" --entrypoint node "$image" -e '
    require("node:http").createServer((_,response)=>response.end("synthetic")).listen(4000,"0.0.0.0")
' >/dev/null
target="$(docker inspect --format '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$tripwire")"
docker run --rm --pull never --entrypoint node "$image" -e '
    (async () => {
        for (let attempt = 0; attempt < 12; attempt++) {
            const response = await fetch("http://" + process.argv[1] + ":4000", {
                signal: AbortSignal.timeout(1500),
            }).catch(() => null);
            if (response?.ok) return;
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        process.exitCode = 1;
    })();
' "$target"

docker run -d --pull never --network none --cap-drop ALL --security-opt no-new-privileges \
    --name "$anchor" --mount "type=bind,src=$PWD/synthetic.mjs,dst=/fixture.mjs,readonly" \
    --entrypoint node "$image" /fixture.mjs >/dev/null
anchor_pid="$(docker inspect --format '{{.State.Pid}}' "$anchor")"
sudo python3 -B -c 'from worker import verify_namespace; import sys; verify_namespace(int(sys.argv[1]))' "$anchor_pid"
docker run --rm --pull never --network "container:$anchor" --cap-drop ALL \
    --security-opt no-new-privileges --entrypoint node "$image" -e '
    fetch("http://" + process.argv[1] + ":4000", {signal:AbortSignal.timeout(2500)})
      .then(() => { process.exitCode = 1; })
      .catch(error => { if (!["ENETUNREACH","EHOSTUNREACH"].includes(error.cause?.code)) process.exitCode = 1; });
' "$target"

docker run --rm --pull never --network none --entrypoint node \
    --mount "type=bind,src=$PWD/synthetic.mjs,dst=/fixture.mjs,readonly" "$image" /fixture.mjs fixture |
    docker run --rm --pull never -i --network "container:$anchor" --cap-drop ALL --security-opt no-new-privileges \
      --read-only --tmpfs /tmp --shm-size 256m --log-driver none "$image" |
    grep -Fx OPS01_FUNCTIONAL_PASS
