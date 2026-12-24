"""Disposable local MinIO IAM and MongoDB test. No Compose, live env or external services."""
from staging_recovery import ROLLBACK, cold_restore, verify_sensitive, cookie
import http.client
import json
import shutil
import socket
import ssl
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
from urllib.request import ProxyHandler, build_opener

HERE = Path(__file__).resolve().parent
APP = Path(sys.argv[1]).resolve()
CONTEXT = os.environ.get("TEST_DOCKER_CONTEXT", "desktop-linux")
MONGO = "mongo@sha256:1f995ad6fdb93244a1addab1b58f934a0bc2f5643c38e02f5e9d7f0c7d227a7b"
MINIO = "sha256:14cea493d9a34af32f524e538b8346cf79f3321eff8e708c1e2960462bd8936e"
CANDIDATE = "1f2e5984fda5b675b057a6b0eb4a61c67c436c9a"
RUN = "iam-test-" + secrets.token_hex(8)
DOCKER = ["docker", "--context", CONTEXT]
HOST = {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"]}
QEMU = os.environ.get("TEST_QEMU_X86_64")
containers = set()


def run(args, env=HOST, stdin=None, cwd=HERE, timeout=90, show=False):
    # Never log arguments or stderr (mc and the SDK can echo credentials).
    try:
        result = subprocess.run(args, input=stdin, text=True, capture_output=True,
                                env=env, cwd=cwd, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise RuntimeError(args[0] + " timed out") from None
    if show:
        print(result.stdout, end="", flush=True)
    if result.returncode and args[0] == "docker" and "exec" in args:
        for line in result.stderr.splitlines():
            if line.startswith("Storage acceptance failed during "):
                print(line, flush=True)
    if result.returncode:
        raise RuntimeError(args[0] + " failed, exit " + str(result.returncode))
    return result.stdout.strip()


def start(name, port, options, env, platform="linux/amd64"):
    name = RUN + "-" + name
    containers.add(name)
    run(DOCKER + ["run", "--platform", platform, "--pull=never", "--rm", "-d",
                  "--label", "kamooni.fixture=" + RUN, "--name", name,
                  "-p", "127.0.0.1::" + str(port)] + options, env)
    binding = run(DOCKER + ["port", name, str(port) + "/tcp"])
    if not binding.startswith("127.0.0.1:") or not binding[10:].isdigit():
        raise RuntimeError("expected a single loopback port")
    return binding[10:]


def stop(name):
    run(DOCKER + ["stop", "-t", "35", name])
    # Docker Desktop can acknowledge stop before --rm detaches the volume.
    for _ in range(30):
        if not run(DOCKER + ["ps", "-aq", "--filter", "name=^/" + name + "$"]):
            break
        time.sleep(0.2)
    else:
        raise RuntimeError("fixture was not removed after stop")
    containers.remove(name)


def build_routes(directory):
    # Isolate the two production routes from unrelated layouts, fonts and background jobs.
    web = Path(directory) / "web"
    (web / "src/app").mkdir(parents=True)
    for name in ("storage", "uploads"):
        shutil.copytree(APP / "src/app" / name, web / "src/app" / name)
    for path in (APP / "src").iterdir():
        if path.is_dir() and path.name != "app":
            (web / "src" / path.name).symlink_to(path, target_is_directory=True)
    (web / "node_modules").symlink_to(APP / "node_modules", target_is_directory=True)
    for name in ("package.json", "tsconfig.json", "next.config.mjs"):
        shutil.copyfile(APP / name, web / name)
    config = json.loads((web / "tsconfig.json").read_text())
    config["include"] = ["next-env.d.ts", "src/app/**/*.ts", ".next/types/**/*.ts"]
    (web / "tsconfig.json").write_text(json.dumps(config))
    env = {"HOME": directory, "PATH": HOST["PATH"], "NEXT_TELEMETRY_DISABLED": "1",
           "IS_BUILD": "true", "NODE_ENV": "production", "MONGODB_URI": "mongodb://127.0.0.1:1/unused",
           "MINIO_HOST": "127.0.0.1", "MINIO_PORT": "1"}
    run(["node", "node_modules/next/dist/bin/next", "build", "--no-lint"], env, cwd=web, timeout=240)
    return web


def exercise_ingress(web, env, suspend, legacy_grant):
    """Run the unmodified staging file with synthetic TLS and local Docker DNS."""
    nginx = "nginx:1.28-alpine"
    platform = "linux/" + run(DOCKER + ["image", "inspect", nginx, "--format", "{{.Architecture}}"])
    cert = web.parent / "fullchain.pem"
    key = web.parent / "privkey.pem"
    run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-keyout", str(key), "-out", str(cert), "-subj", "/CN=localhost",
         "-addext", "subjectAltName=IP:127.0.0.1"])
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    db = "circles_stage1a_" + env["DB_NAME"]
    uri = f"mongodb://{env['DB_USER']}:{env['DB_PASSWORD']}@127.0.0.1:{env['DB_PORT']}/{db}"
    runtime = dict(env, NODE_ENV="production", NEXT_TELEMETRY_DISABLED="1", IS_BUILD="false",
                   MONGODB_URI=uri, CIRCLES_MONGODB_DATABASE=db, REPOSITORY_BACKEND_ENABLED="false",
                   REPOSITORY_MAINTENANCE_ENABLED="false")
    process = subprocess.Popen(["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", str(port)],
                               env=runtime, cwd=web, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError("isolated Next runtime exited")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=1):
                    break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("Next not ready")
        # Docker Desktop bridge only. Keep the application bound to host loopback.
        relay = web.parent / "relay.conf"
        relay.write_text("events {} http { server { listen 3000; location / { "
                         "proxy_set_header Host $http_host; proxy_buffering off; "
                         f"proxy_pass http://host.docker.internal:{port};" + " } } }")
        start("relay", 3000, ["--network", RUN, "--network-alias", "circles",
              "-v", str(relay) + ":/etc/nginx/nginx.conf:ro", nginx], HOST, platform)
        config = HERE.parent / "nginx/nginx.staging.conf"
        # Only the two explicit meeting denials may differ from the reviewed app configuration.
        original = (APP / "nginx/nginx.staging.conf").read_bytes()
        assert original.count(b"        location / {") == 2
        denied = b'        location ~ ^/(dev/meeting|meet(-api)?(/|$)) { access_log off; return 404; }\n\n'
        if config.read_bytes() != original.replace(b"        location / {", denied + b"        location / {"):
            raise RuntimeError("staging ingress differs from the reviewed configuration")
        tls = "/etc/letsencrypt/live/staging.kamooni.org/"
        https = int(start("ingress", 443, ["--network", RUN, "-v", str(config) + ":/etc/nginx/nginx.conf:ro",
                          "-v", str(cert) + ":" + tls + cert.name + ":ro",
                          "-v", str(key) + ":" + tls + key.name + ":ro", nginx], HOST, platform))
        effective = run(DOCKER + ["exec", RUN + "-ingress", "nginx", "-T"])
        assert config.read_text() in effective and "minio:9000" not in effective
        print("PASS nginx -T and exact staging configuration", flush=True)
        context = ssl.create_default_context(cafile=str(cert))

        def request(path, status, method="GET", **headers):
            conn = http.client.HTTPSConnection("127.0.0.1", https, context=context, timeout=20)
            try:
                conn.request(method, path, headers={"Host": "staging.kamooni.org", **headers})
                res = conn.getresponse()
                data = res.read()
                assert res.status == status, (method, path, res.status, status)
                if not path.startswith("/_next/"):
                    assert res.getheader("X-Content-Type-Options") == "nosniff"
                    assert "sandbox" in res.getheader("Content-Security-Policy", "")
                    assert "no-store" in res.getheader("Cache-Control", "")
                    assert res.getheader("Strict-Transport-Security") == "max-age=31536000"
                return res, data
            finally:
                conn.close()

        owner = env["OWNER"]
        for route in ("/storage/", "/uploads/"):
            base = route + owner + "/"
            for ext in ("png", "jpeg", "gif", "webp"):
                res, data = request(base + "image." + ext, 200)
                assert data and res.getheader("Content-Type") == "image/" + ext
                assert res.getheader("Content-Disposition") == "inline"
            path = base + "image.png"
            res, png = request(path, 200)
            etag = res.getheader("ETag")
            assert png.startswith(b"\x89PNG") and etag
            assert request(path, 200, "HEAD")[1] == b""
            assert request(path, 206, Range="bytes=0-11")[1] == png[:12]
            partial, data = request(path, 206, Range="bytes=1-9")
            assert partial.getheader("Content-Disposition") == "attachment" and data == png[1:10]
            request(path, 416, Range="bytes=9999999-")
            request(path, 304, **{"If-None-Match": etag})
            fake, _ = request(base + "fake.png", 200)
            assert fake.getheader("Content-Type") == "application/octet-stream"
            assert fake.getheader("Content-Disposition") == "attachment"
            assert request(base + "large.bin", 200)[1] == b"I" * (4 * 1024 * 1024)
            for key in (owner + "/verification-attachment-test.png", "existing", "circle/guard", "missing"):
                request(route + key, 404)
            print("PASS HTTPS", route, "raster, attachment, guards, headers, ranges, HEAD, validators, 4 MiB", flush=True)

        def optimized(ext, width):
            return "/_next/image?url=%2Fstorage%2F" + owner + "%2Fimage." + ext + "&w=" + str(width) + "&q=75"

        for ext in ("png", "jpeg", "gif", "webp"):
            res, data = request(optimized(ext, 64), 200)
            assert res.getheader("Content-Type", "").startswith("image/") and data
        print("PASS optimized PNG JPEG GIF WebP", flush=True)
        legacy_grant()
        suspend()
        for route in ("/storage/", "/uploads/"):
            request(route + owner + "/image.png", 404, **{"If-None-Match": etag})
            request(route + owner + "/image.png", 404, "HEAD")
        # Next 15 passes the guarded 404 JSON to its image decoder, which rejects it.
        rejected, body = request(optimized("png", 96), 400)
        assert body == b"The requested resource isn't a valid image."
        assert not rejected.getheader("Content-Type", "").startswith("image/")
        print("PASS suspended circle denied on both paths and uncached optimizer request", flush=True)
        cached, data = request(optimized("png", 64), 200)
        assert cached.getheader("X-Nextjs-Cache") in ("HIT", "STALE") and data
        print("OBSERVED previously optimized derivative after suspension:", cached.getheader("X-Nextjs-Cache"), cached.getheader("Cache-Control"), flush=True)
    finally:
        process.terminate()
        process.wait(timeout=20)


def switch_images(directory, data, runtime, node, admin):
    """Use immutable local images on an internal-only application network."""
    internal = RUN + "-offline"
    for name, alias in (("s3", "minio"), ("db", "db")):
        run(DOCKER + ["network", "connect", "--alias", alias, internal, RUN + "-" + name])
    media = json.loads((Path(directory) / "media.json").read_text())
    cert = Path(directory) / "switch.pem"
    key = Path(directory) / "switch-key.pem"
    run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-keyout", str(key), "-out", str(cert), "-subj", "/CN=localhost",
         "-addext", "subjectAltName=IP:127.0.0.1"])
    nginx = "nginx:1.28-alpine"
    platform = "linux/" + run(DOCKER + ["image", "inspect", nginx, "--format", "{{.Architecture}}"])
    tls = "/etc/letsencrypt/live/staging.kamooni.org/"
    config = HERE.parent / "nginx/nginx.staging.conf"
    gate = (HERE / "verify-staging-storage.cjs").read_text()
    images = {}
    for sha in (CANDIDATE, ROLLBACK):
        ref = "kamooni-6dd:" + sha[:8]
        info = json.loads(run(DOCKER + ["image", "inspect", ref]))[0]
        assert info["Config"]["Labels"]["kamooni.local.6dd"] == sha
        images[sha] = info["Id"]
    assert images[CANDIDATE] != images[ROLLBACK]
    for index, sha in enumerate([ROLLBACK, CANDIDATE, ROLLBACK, CANDIDATE]):
        name = RUN + "-app"
        containers.add(name)
        fields = [item for k in runtime for item in ("-e", k)]
        run(DOCKER + ["run", "--pull=never", "--rm", "-d", "--name", name, "--label",
                      "kamooni.fixture=" + RUN, "--network", internal, "--network-alias", "circles",
                      "-v", data["app"] + ":/circles", "-v", data["users"] + ":/circles/users",
                      *fields, images[sha]], dict(HOST, **runtime))
        assert run(DOCKER + ["inspect", "--format", "{{.Image}}", name]) == images[sha]
        check = """const fs=require('fs');
        if(process.env.KAMOONI_MEETINGS_ENABLED!=="false"||process.env.KAMOONI_MEETING_BRIDGE!==""||
           process.env.REPOSITORY_BACKEND_ENABLED!=="false"||process.env.REPOSITORY_MAINTENANCE_ENABLED!=="false")process.exit(1);
        if(fs.readFileSync('/app/.kamooni-deployment-role','utf8').trim()!=='staging')process.exit(1);
        if(!fs.existsSync('/circles/server/privateKey.pem'))process.exit(1);
        fetch('http://127.0.0.1:3000/api/version').then(r=>r.json()).then(v=>console.log(v.gitSha)).catch(()=>process.exit(1))"""
        for _ in range(30):
            probe = subprocess.run(DOCKER + ["exec", name, "node", "-e", check],
                                   env=HOST, capture_output=True, text=True, timeout=15)
            if probe.returncode == 0:
                assert probe.stdout.strip() == sha
                break
            if not run(DOCKER + ["ps", "-q", "--filter", "name=^/" + name + "$"]):
                raise RuntimeError("disposable application exited")
            time.sleep(1)
        else:
            raise RuntimeError("application version check timed out")
        port = int(start("tls", 443, ["--network", "name=" + RUN, "--network", "name=" + internal,
                   "-v", str(config) + ":/etc/nginx/nginx.conf:ro",
                   "-v", str(cert) + ":" + tls + "fullchain.pem:ro",
                   "-v", str(key) + ":" + tls + "privkey.pem:ro", nginx], HOST, platform))
        # A published Docker port can accept connections before nginx starts TLS.
        context = ssl.create_default_context(cafile=str(cert))
        for attempt in range(30):
            conn = http.client.HTTPSConnection("127.0.0.1", port, context=context, timeout=10)
            try:
                conn.request("GET", "/api/version", headers={"Host": "staging.kamooni.org"})
                response = conn.getresponse()
                assert response.status == 200 and json.loads(response.read())["gitSha"] == sha
                break
            except (ssl.SSLEOFError, ConnectionError):
                if attempt == 29 or not run(DOCKER + ["ps", "-q", "--filter", "name=^/" + RUN + "-tls$"]):
                    raise
                time.sleep(0.3)
            finally:
                conn.close()
        print("PASS running image, internal and HTTPS version", sha, images[sha], flush=True)
        for route in ("/meet", "/meet/new", "/meet%2Fnew", "/meet-api", "/meet-api/ready",
                      "/meet-api/ws?ticket=synthetic", "/dev/meeting", "/dev/meeting/identity"):
            conn = http.client.HTTPSConnection("127.0.0.1", port, context=context, timeout=10)
            try:
                conn.request("GET", route, headers={"Host": "staging.kamooni.org",
                             "Upgrade": "websocket", "Connection": "Upgrade"})
                denied = conn.getresponse()
                assert denied.status == 404 and b"nginx" in denied.read() and not denied.getheader("Location"), route
            finally:
                conn.close()
        print("PASS meetings disabled and HTTPS/WebSocket routes denied", flush=True)
        verify_sensitive(port, cert, media, runtime["CIRCLES_JWT_SECRET"])
        controls = dict(media, cookie=cookie(media["did"], runtime["CIRCLES_JWT_SECRET"]))
        if index == 0:
            def expect_failure(phase, *overrides, fixture=controls):
                rejected = subprocess.run(DOCKER + ["exec", "-i", *overrides, name, "node", "-e", gate], input=json.dumps(fixture),
                                          env=HOST, capture_output=True, text=True, timeout=80)
                assert rejected.returncode and "Storage acceptance failed during " + phase in rejected.stderr, phase
                print("PASS deployment gate rejected fixture during", phase, flush=True)

            for flag in ("REPOSITORY_BACKEND_ENABLED", "REPOSITORY_MAINTENANCE_ENABLED"):
                expect_failure("configuration", "-e", flag + "=true")
            expect_failure("circles readiness", "-e", "MINIO_ROOT_PASSWORD=invalid-fixture")
            for field in ("suspended", "legacy"):
                expect_failure("signed " + field, fixture=dict(controls, **{field: controls[field] + ".absent"}))
            expect_failure("authenticated route", fixture=dict(controls, cookie="token=invalid"))
            node("permit-probe", **admin)
            expect_failure("circles anonymous direct access")
            for mode in ("remove-grant", "restore-grant", "remove-grant"):
                node(mode, **admin)
            node("permit-list", **admin)
            expect_failure("circles anonymous listing")
            node("remove-list", **admin)
        result = run(DOCKER + ["exec", "-i", name, "node", "-e", gate], HOST, json.dumps(controls), timeout=80)
        assert "Staging storage acceptance passed" in result
        print("PASS storage acceptance gate with restricted credentials", flush=True)
        stop(RUN + "-tls")
        stop(name)


def test(directory):
    web = build_routes(directory)
    print("PASS focused Next production build", flush=True)
    root, password = secrets.token_hex(8), secrets.token_hex(32)
    common = {"HOME": directory, "PATH": HOST["PATH"], "IS_BUILD": "true", "NODE_ENV": "test",
              "DB_USER": secrets.token_hex(8), "DB_PASSWORD": secrets.token_hex(32),
              "DB_NAME": "test_" + secrets.token_hex(8), "MINIO_HOST": "127.0.0.1",
              "LOCAL_FS_STORAGE": "false", "CIRCLES_URL": "http://127.0.0.1"}
    options = ["-v", RUN + ":/data/db"]
    if QEMU:
        options += ["-v", str(Path(QEMU).resolve(strict=True)) + ":/qemu:ro",
                    "--entrypoint", "/qemu", MONGO, "-cpu", "max", "/usr/bin/mongod", "/usr/bin/mongod"]  # tonistiigi binfmt expects argv[0]
    else:
        options += ["--entrypoint", "/usr/bin/mongod", MONGO]
    options += ["--bind_ip_all", "--wiredTigerCacheSizeGB", "0.25"]
    source = (HERE / "staging-minio.integration.cjs").read_text()

    def node(mode, **kwargs):
        run(["node", "--import", "tsx", "-"], dict(common, MODE=mode, **kwargs),
            source, APP, timeout=180, show=True)

    # Only generated database credentials are created during loopback bootstrap.
    common["DB_PORT"] = start("init", 27017, options, HOST)
    node("bootstrap")
    stop(RUN + "-init")
    common["DB_PORT"] = start("db", 27017, options + ["--auth"], HOST)
    node("authenticate")

    storage_volume = original["storage"]

    def start_storage():
        common["MINIO_PORT"] = start("s3", 9000, [
            "-v", storage_volume + ":/data", "-e", "MINIO_ROOT_USER", "-e", "MINIO_ROOT_PASSWORD", "-e", "MINIO_BROWSER=off",
            "-e", "MINIO_UPDATE=off", "--entrypoint", "minio", MINIO, "server", "/data"],
            dict(HOST, MINIO_ROOT_USER=root, MINIO_ROOT_PASSWORD=password))
        endpoint = "127.0.0.1:" + common["MINIO_PORT"]
        opener = build_opener(ProxyHandler({}))
        for _ in range(60):
            try:
                with opener.open("http://" + endpoint + "/minio/health/ready", timeout=2) as reply:
                    if reply.status == 200:
                        break
            except OSError:
                time.sleep(1)
        else:
            raise RuntimeError("local MinIO did not become ready")

        return endpoint

    endpoint = start_storage()

    def mc(*args):
        return run(["mc", "--config-dir", directory, "--no-color", *args],
                   dict(common, MC_HOST_fixture=f"http://{root}:{password}@{endpoint}"))

    admin = dict(MINIO_ROOT_USERNAME=root, MINIO_ROOT_PASSWORD=password)

    def provision(apply=False, reject=None):
        operator = {"HOME": directory, "PATH": HOST["PATH"], "MINIO_HOST": "127.0.0.1",
                    "MINIO_PORT": common["MINIO_PORT"], "MINIO_OPERATOR_ACCESS_KEY": root,
                    "MINIO_OPERATOR_SECRET_KEY": password}
        result = subprocess.run(["node", "--import", "tsx", "scripts/provision-storage.ts"]
                                + (["--apply"] if apply else []), cwd=APP, env=operator,
                                capture_output=True, text=True, timeout=30)
        if reject:
            if not result.returncode or reject not in result.stderr:
                raise RuntimeError("expected provisioning refusal: " + reject)
        elif result.returncode:
            raise RuntimeError("operator provisioning failed")

    provision(reject="Buckets missing")
    provision(apply=True)
    provision()
    provision(apply=True)
    node("provision", **admin)
    template = HERE / "staging-minio-policy.json"
    mc("admin", "policy", "create", "fixture", "restricted", str(template))

    def identity():
        user, secret = secrets.token_hex(8), secrets.token_hex(32)
        mc("admin", "user", "add", "fixture", user, secret)
        mc("admin", "policy", "attach", "fixture", "restricted", "--user", user)
        denied = subprocess.run(["mc", "--config-dir", directory, "--json", "admin", "user", "list", "limited"],
                                env=dict(common, MC_HOST_limited=f"http://{user}:{secret}@{endpoint}"),
                                capture_output=True, text=True, timeout=30)
        if not denied.returncode or "denied" not in (denied.stdout + denied.stderr).lower():
            raise RuntimeError("IAM denial not confirmed")
        print("PASS admin user listing denied", flush=True)
        return dict(MINIO_ROOT_USERNAME=user, MINIO_ROOT_PASSWORD=secret)

    previous, creds = identity(), identity()
    node("restricted", **creds)
    node("audit", **admin)
    node("unsafe", **admin)
    provision(apply=True, reject="deny-only")
    node("privacy-check", **creds)
    node("protect", **admin)
    provision()
    node("deny-roundtrip", **creds)
    node("check-protection", **admin)

    # Cold restart the two disposable services on the same test-only volumes.
    stop(RUN + "-s3")
    stop(RUN + "-db")
    common["DB_PORT"] = start("db", 27017, options + ["--auth"], HOST)
    node("authenticate")
    endpoint = start_storage()
    provision()
    node("rollback", **previous)
    node("rollback", **creds)
    node("check-protection", **admin)
    common["OWNER"] = secrets.token_hex(12)
    node("seed-web", **creds)
    password_fixture = secrets.token_hex(32)
    node("seed-identity", APP_DIR=directory + "/identity", FIXTURE_PASSWORD=password_fixture, **creds)
    node("seed-sensitive", **creds)
    node("snapshot", **admin)
    stop(RUN + "-s3")
    stop(RUN + "-db")
    db_name = "circles_stage1a_" + common["DB_NAME"]
    runtime = dict(creds, APP_DIR="/circles", CIRCLES_LOCAL_AUTH_DIR="false", IS_BUILD="false",
                   ONBOARDING_USERS_DIR="/circles/users", CIRCLES_JWT_SECRET=secrets.token_hex(32),
                   MONGODB_URI=f"mongodb://{common['DB_USER']}:{common['DB_PASSWORD']}@db:27017/{db_name}",
                   CIRCLES_MONGODB_DATABASE=db_name, CIRCLES_HOST="circles", CIRCLES_PORT="3000",
                   HOSTNAME="0.0.0.0", PORT="3000", CIRCLES_URL="https://fixture.invalid",
                   MINIO_HOST="minio", MINIO_PORT="9000", MINIO_BUCKET="circles",
                   MINIO_PRIVATE_BUCKET="circles-private", MINIO_VERIFICATION_BUCKET="circles-verification",
                   REPOSITORY_BACKEND_ENABLED="false", REPOSITORY_MAINTENANCE_ENABLED="false",
                   KAMOONI_MEETINGS_ENABLED="false", KAMOONI_MEETING_BRIDGE="",
                   NEXT_TELEMETRY_DISABLED="1", EMAIL_TRANSPORT="mailpit", PAYMENTS_ENABLED="false", VDB_ENABLED="false")
    server, restored = cold_restore(DOCKER, HOST, directory, original, recovered,
                                    dict(MINIO_ROOT_USER=root, MINIO_ROOT_PASSWORD=password), runtime)
    root, password = server["MINIO_ROOT_USER"], server["MINIO_ROOT_PASSWORD"]
    assert restored == runtime
    node("verify-identity", APP_DIR=directory + "/restored-identity", FIXTURE_PASSWORD=password_fixture, **creds)
    options[1] = recovered["db"] + ":/data/db"
    storage_volume = recovered["storage"]
    common["DB_PORT"] = start("db", 27017, options + ["--auth"], HOST)
    node("authenticate")
    endpoint = start_storage()
    provision()
    node("compare", **admin)
    node("rollback", **previous)
    node("rollback", **creds)
    switch_images(directory, recovered, restored, node, admin)
    for status in ("Enabled", "Suspended"):
        node("set-" + status, **admin)
        node("guard-" + status, **creds)
    exercise_ingress(web, dict(common, **creds), lambda: node("suspend", **creds),
                     lambda: node("legacy-public", **admin))


if __name__ == "__main__":
    if not __debug__:
        sys.exit("Assertions must be enabled")
    if not run(DOCKER + ["context", "inspect", CONTEXT, "--format", "{{.Endpoints.docker.Host}}"]).startswith("unix://"):
        sys.exit("Local Docker socket required")
    if (run(["git", "rev-parse", "HEAD"], cwd=APP) != CANDIDATE
            or run(["git", "--no-optional-locks", "status", "--porcelain"], cwd=APP)
            or any((APP / f).exists() for f in (".env", ".env.test", ".env.local", ".env.test.local"))):
        sys.exit("Expected clean, pinned application checkout without dotenv inputs")
    version = run(DOCKER + ["run", "--platform", "linux/amd64", "--pull=never", "--rm",
                            "--network", "none", "--entrypoint", "minio", MINIO, "--version"])
    if "RELEASE.2025-09-07T16-13-09Z" not in version:
        sys.exit("Unexpected MinIO release")
    print("PASS MinIO RELEASE.2025-09-07T16-13-09Z", flush=True)
    run(DOCKER + ["network", "create", "--label", "kamooni.fixture=" + RUN, RUN])
    volumes = []
    try:
        run(DOCKER + ["network", "create", "--internal", "--label", "kamooni.fixture=" + RUN, RUN + "-offline"])
        original = {"db": RUN, "storage": RUN + "-storage", "app": RUN + "-app", "users": RUN + "-users"}
        recovered = {key: volume + "-restore" for key, volume in original.items()}
        for volume in [*original.values(), *recovered.values()]:
            run(DOCKER + ["volume", "create", "--label", "kamooni.fixture=" + RUN, volume])
            volumes.append(volume)
        with tempfile.TemporaryDirectory() as tmp:
            test(tmp)
    finally:
        for name in list(containers):
            if run(DOCKER + ["ps", "-aq", "--filter", "name=^/" + name + "$",
                             "--filter", "label=kamooni.fixture=" + RUN]):
                stop(name)
        for volume in volumes:
            run(DOCKER + ["volume", "rm", volume])
        run(DOCKER + ["network", "rm", RUN + "-offline", RUN])
