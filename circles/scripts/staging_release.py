"""Pre-mutation and acceptance gates for the two staging migration revisions only."""
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import sys
import time

HERE = Path(__file__).resolve().parent
ROOT = Path("/etc/kamooni-staging")
INPUT = Path("/home/ubuntu/.config/kamooni-staging")
LEDGER = Path("/home/ubuntu/.local/state/kamooni-staging/verified-images.tsv")
ROLLBACK = "a5c62935b85d217725e6d594372dddb333fb420c"
CANDIDATE = "1f2e5984fda5b675b057a6b0eb4a61c67c436c9a"
PROJECT = "kamooni_staging"
IMAGE = r"sha256:[0-9a-f]{64}"
MOUNTS = {"db": {"/data/db": "db"}, "minio": {"/data": "storage"},
          "circles": {"/circles": "circles", "/circles/users": "circles_users"}}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def command(*args, data=None):
    result = subprocess.run(args, input=data, capture_output=True, timeout=80)
    require(result.returncode == 0, "external verification failed")
    return result.stdout.decode().strip()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def protected(path, uid=None):
    uid = os.geteuid() if uid is None else uid
    for entry in [path.parent, path]:
        info = entry.lstat()
        require(entry.resolve() == entry and info.st_uid == uid and not info.st_mode & (0o022 if uid == 0 else 0o077),
                "unsafe gate input ownership or mode")
    require(path.is_file() and info.st_nlink == 1, "unsafe gate input")
    return path.read_bytes()


def tag(sha):
    return "kamooni-staging-circles:" + sha[:8]


def ledger(raw, first, sha, image=None):
    require(sha == (ROLLBACK if first else CANDIDATE), "unexpected migration target")
    if raw is None:
        require(first, "verified ledger missing")
        return []
    require(raw and raw.endswith(b"\n"), "empty or incomplete ledger")
    rows = []
    for line in raw.decode("ascii").split("\n")[:-1]:
        commit, ident, ref, stamp = line.split("\t")
        require(re.fullmatch("[0-9a-f]{40}", commit) and re.fullmatch(IMAGE, ident)
                and ref == tag(commit) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", stamp),
                "invalid ledger identity")
        datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ")
        require(not any(commit == r[0] or ident == r[1] or ref == r[2] for r in rows), "duplicate ledger mapping")
        require(commit != sha and ref != tag(sha) and ident != image, "target conflicts with verified image")
        rows.append((commit, ident, ref, stamp))
    require(first or rows[-1][0] == ROLLBACK, "restricted rollback must be qualified first")
    return rows


def evidence(raw, sha, infra, first, env, policy, now):
    key = ROOT / "reviewer.pem"
    protected(key, 0)
    payload = protected(INPUT / "release.json")
    signature = INPUT / "release.sig"
    protected(signature)
    command("openssl", "dgst", "-sha256", "-verify", str(key), "-signature", str(signature), data=payload)
    proof = json.loads(payload)
    expected = {"project": PROJECT, "target": sha, "infrastructure": infra,
                "mode": "qualify" if first else "deploy", "ledger": digest(raw) if raw is not None else "absent",
                "principal": digest(env["MINIO_ROOT_USERNAME"].encode()), "effectivePolicy": policy,
                "groups": [], "extraPolicies": [], "additionalKeys": [], "isAdmin": False,
                "anonymousGrants": [], "offlineRecoveryVerified": True, "syntheticOnly": True}
    for name, value in expected.items():
        require(type(proof[name]) is type(value) and proof[name] == value, "review evidence mismatch")
    require(isinstance(proof["observedAt"], int) and 0 <= now - proof["observedAt"] <= 3600, "stale or future evidence")
    require(re.fullmatch("[0-9a-f]{64}", proof["inventorySha256"]), "missing independent inventory digest")
    inventory = protected(INPUT / "iam-inventory.json")
    require(digest(inventory) == proof["inventorySha256"], "IAM inventory changed")
    audit = json.loads(inventory)
    for field in ("principal", "effectivePolicy", "groups", "extraPolicies", "additionalKeys",
                  "isAdmin", "anonymousGrants", "observedAt", "project", "volumes", "images"):
        require(type(audit[field]) is type(proof[field]) and audit[field] == proof[field], "IAM inventory mismatch")
    require(audit["enabled"] is True and audit["inheritedGrants"] == [] and audit["policyCount"] == 1,
            "unverified effective grants")
    require(re.fullmatch(IMAGE, proof["previousImage"]), "missing existing image")
    require(proof["allowMissingLedger"] is (first and raw is None), "unexpected ledger state")
    return proof, digest(payload)


def container(service):
    ids = command("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + PROJECT,
                  "--filter", "label=com.docker.compose.service=" + service).splitlines()
    require(len(ids) == 1, "missing or ambiguous staging service")
    return json.loads(command("docker", "inspect", ids[0]))[0]


def image_id(ref):
    return command("docker", "image", "inspect", "--format", "{{.Id}}", ref)


def quiet_window():
    # Query Docker directly, including orphans hidden by profiles and non-running states.
    # A stopped pilot may remain on disk. Never call /idle here (it drains new hosts).
    states = command("docker", "ps", "-a", "--filter", "label=com.docker.compose.project=" + PROJECT,
                     "--format", '{{.Label "com.docker.compose.service"}}:{{.State}}').splitlines()
    require("circles:running" in states, "cannot confirm staging project state")
    for row in states:
        service, separator, state = row.partition(":")
        require(service and separator and state, "indeterminate staging container")
        if service in ("meeting-gateway", "meeting-rtc", "cron"):
            require(state == "exited", "meeting services and cron must be stopped")
    # Docker may publish through NAT without a listening userspace proxy.
    ports = command("docker", "ps", "--format", "{{.Ports}}")
    for start, end in re.findall(r":(\d+)(?:-(\d+))?->", ports):
        require(int(start) > 7882 or int(end or start) < 7881, "published meeting media port")
    require(not command("ss", "-H", "-lntu", "sport = :7881 or sport = :7882"), "meeting media listener")


def persistence(proof, model, runtime):
    require(not command("docker", "ps", "-q", "--filter", "label=com.docker.compose.project=" + PROJECT,
                        "--filter", "label=com.docker.compose.service=cron"), "cron must remain inactive")
    quiet_window()
    for name, paths in MOUNTS.items():
        obj = container(name)
        require(obj["State"]["Running"], "service unavailable")
        actual = dict(item.split("=", 1) for item in obj["Config"]["Env"])
        # Older services may still carry inert defaults. After migration only
        # circles receives these keys, and both values must be explicit.
        off = {"KAMOONI_MEETINGS_ENABLED": "false", "KAMOONI_MEETING_BRIDGE": ""}
        settings = {k: v for k, v in actual.items() if k.startswith(("KAMOONI_MEETING", "KAMOONI_MAP_MEETING"))}
        if runtime:
            require(settings == (off if name == "circles" else {}), "unexpected meeting settings")
        else:
            require(settings.items() <= off.items(), "unsafe source meeting settings")
        if name == "circles" and not runtime:
            current = actual
            require(current.get("APP_DIR", "/circles") == "/circles"
                    and current.get("ONBOARDING_USERS_DIR", "/circles/users") == "/circles/users"
                    and current.get("CIRCLES_LOCAL_AUTH_DIR", "false") == "false"
                    and current.get("IS_BUILD", "false") == "false"
                    and current.get("NODE_ENV") == "production" and current.get("CIRCLES_HOST") == "circles"
                    and current.get("CIRCLES_URL") == "https://staging.kamooni.org"
                    and all(current.get(k, "false") == "false" for k in
                            ("REPOSITORY_BACKEND_ENABLED", "REPOSITORY_MAINTENANCE_ENABLED")),
                    "unsafe source identity or runtime mode")
        if name != "circles":
            ref = model["services"][name]["image"]
            require(re.fullmatch(IMAGE, obj["Image"]) and image_id(ref) == obj["Image"] == proof["images"][name],
                    "persistent image drift")
        mounts = {m["Destination"]: m for m in obj["Mounts"]}
        # The official Mongo image also declares an anonymous /data/configdb.
        require(len(mounts) == len(obj["Mounts"]) and set(paths) <= set(mounts)
                and set(mounts) - set(paths) <= ({"/data/configdb"} if name == "db" else set()),
                "unexpected runtime mount")
        if "/data/configdb" in mounts:
            extra = mounts["/data/configdb"]
            require(extra["Type"] == "volume" and re.fullmatch("[a-f0-9]{64}", extra["Name"]),
                    "unexpected config database mount")
        for path, source in paths.items():
            mount = mounts[path]
            volume = PROJECT + "_" + source
            require(mount["Type"] == "volume" and mount["Name"] == volume and mount["RW"],
                    "incorrect runtime volume")
            info = json.loads(command("docker", "volume", "inspect", volume))[0]
            require(info["Driver"] == "local" and not info["Options"] and info["Mountpoint"] == mount["Source"]
                    and info["CreatedAt"] == proof["volumes"][source]
                    and info["Labels"]["com.docker.compose.project"] == PROJECT
                    and info["Labels"]["com.docker.compose.volume"] == source, "unverified persistent volume")
        if runtime:
            expected = model["services"][name]["environment"]
            for k, v in expected.items():
                if k.startswith(("MINIO_", "MONGO", "REPOSITORY_")) or k in (
                        "APP_DIR", "IS_BUILD", "CIRCLES_LOCAL_AUTH_DIR", "ONBOARDING_USERS_DIR"):
                    require(actual.get(k) == v, "runtime configuration mismatch")
            require(not any(k.startswith("MINIO_") and k not in expected for k in actual
                            if k in ("MINIO_ROOT_USER", "MINIO_ROOT_USERNAME", "MINIO_ROOT_PASSWORD")),
                    "unexpected runtime storage credential")
    return obj


def durable_create(path, value):
    # O_EXCL makes consumption irreversible even across a crash or competing invocations.
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
        out.write(value)
        out.flush()
        os.fsync(out.fileno())
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def advance(stage, pinned, image=None, target=None):
    # The shell holds the single-use continuation in memory. Only its hash reaches disk.
    # Reserve the next phase before doing any work. On failure no continuation is returned.
    identity, _, secret = pinned.partition(":")
    require(re.fullmatch("[a-f0-9]{64}", identity), "invalid evidence identity")
    path = LEDGER.parent / ("release-" + identity)
    previous = {"built": "before", "accept": "built", "publish": "accept"}
    bindings = {"before": "", "built": image, "accept": str(image) + ":" + str(target), "publish": ""}
    if stage in previous:
        require(re.fullmatch("[a-f0-9]{64}", secret), "missing continuation")
        binding = bindings[previous[stage]]
        require(protected(path.with_suffix("." + previous[stage])) == digest((secret + binding).encode()).encode(),
                "wrong attempt or build")
    else:
        require(stage == "before" and pinned == identity, "invalid phase")
    next_secret = secrets.token_hex(32)
    binding = bindings[stage]
    durable_create(path.with_suffix("." + stage), digest((next_secret + binding).encode()).encode())
    return identity + ":" + next_secret


def current(identity, proof, raw):
    require(digest(protected(INPUT / "release.json")) == identity, "release changed")
    require((protected(LEDGER) if os.path.lexists(LEDGER) else None) == raw, "ledger changed")
    require(0 <= time.time() - proof["observedAt"] <= 3600, "expired release")


def publish(raw, sha, image, identity, proof):
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    content = (raw or b"") + ("\t".join([sha, image, tag(sha), stamp]) + "\n").encode()
    # Preserve the four-column rollback format. A receipt is authoritative only for
    # the matching ledger bytes (or prefix after later successful deployments).
    receipt = LEDGER.parent / ("verified-" + digest(content) + ".release")
    fd, name = tempfile.mkstemp(dir=LEDGER.parent, prefix=".verified-images.")
    try:
        with os.fdopen(fd, "wb") as out:
            os.fchmod(out.fileno(), 0o600)
            out.write(content)
            out.flush()
            os.fsync(out.fileno())
        durable_create(receipt, (identity + "\n").encode())
        require(protected(Path(name)) == content, "ledger candidate changed")
        current(identity, proof, raw)
        os.replace(name, LEDGER)
    finally:
        Path(name).unlink(missing_ok=True)


def gate(stage, sha, mode, model_file, image=None, target=None, *, pin=None):
    require(stage in ("before", "built", "accept", "publish"), "unknown release phase")
    if stage == "before":
        require(pin is None and image is None and target is None, "unexpected preflight inputs")
        identity = check(stage, sha, mode, model_file)
        return advance(stage, identity)
    continuation = advance(stage, pin, image, target)
    identity = pin.split(":")[0]
    check(stage, sha, mode, model_file, image, target, identity)
    return identity if stage == "publish" else continuation


def check(stage, sha, mode, model_file, image=None, target=None, identity=None):
    first = mode == "qualify"
    require(mode in ("qualify", "deploy") and stage in ("before", "built", "accept", "publish"), "unknown phase")
    require(LEDGER.parent.resolve() == LEDGER.parent and LEDGER.parent.is_dir()
            and LEDGER.parent.stat().st_uid == os.geteuid() and not LEDGER.parent.stat().st_mode & 0o077,
            "missing or unsafe ledger directory")
    raw = protected(LEDGER) if os.path.lexists(LEDGER) else None
    rows = ledger(raw, first, sha, image)
    model = json.loads(Path(model_file).read_text())
    env = model["services"]["circles"]["environment"]
    proof, observed = evidence(raw, sha, command("git", "-C", str(HERE), "rev-parse", "HEAD"), first, env,
                     json.loads((HERE / "staging-minio-policy.json").read_text()), time.time())
    if stage == "before":
        identity = observed
    require(observed == identity, "signed release substituted")
    runtime = stage in ("accept", "publish")
    app = persistence(proof, model, runtime)
    if rows or runtime:
        expected_sha = sha if runtime else rows[-1][0]
        version = command("docker", "exec", app["Id"], "cat", "/app/VERSION")
        require([line for line in version.splitlines() if line.startswith("gitSha=")] == ["gitSha=" + expected_sha],
                "embedded image SHA disagrees with deployment record")
    for commit, ident, ref, _ in rows[-3:]:
        require(image_id(ref) == ident, "retained rollback unavailable")
    if not runtime:
        require(image_id(proof["previousImage"]) == proof["previousImage"], "previous image missing")
        require(app["Image"] == proof["previousImage"] and (not rows or
                (app["Image"] == rows[-1][1] and app["Config"]["Image"] == rows[-1][2])),
                "current image and recovery record disagree")
        # Detect symlinks or missing credentials before recreating any existing service.
        command("docker", "exec", "-i", app["Id"], "node", "-e", """
            const fs=require('fs'),crypto=require('crypto'), c=JSON.parse(fs.readFileSync(0,'utf8'));
            if(!/^[a-f0-9]{64}$/.test(c.did))process.exit(1);
            const user='/circles/users/'+c.did+'/';
            for(const file of [user+'salt.bin',user+'iv.bin',user+'privateKey.pem.enc',user+'publicKey.pem',
                    '/circles/server/publicKey.pem','/circles/server/privateKey.pem']){
                if(fs.realpathSync(file)!==file||!fs.statSync(file).isFile()||!fs.statSync(file).size)process.exit(1);
            }
            for(const [file,id] of [[user+'publicKey.pem',c.did],['/circles/server/publicKey.pem',c.server]]){
                if(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==id)process.exit(1);
            }
        """, data=json.dumps(proof["controls"]).encode())
    if stage != "before":
        require(re.fullmatch(IMAGE, image) and image_id(tag(sha)) == image, "target image changed")
    if runtime:
        require(app["Image"] == image and app["Config"]["Image"] == tag(sha) and app["Id"].startswith(target)
                and len(target) >= 12, "running candidate changed")
    current(identity, proof, raw)
    if stage == "accept":
        controls = dict(proof["controls"])
        token = protected(INPUT / "probe.cookie").decode().strip()
        require(re.fullmatch(r"token=[\w.-]+", token), "invalid synthetic session")
        controls["cookie"] = token
        result = command("docker", "exec", "-i", app["Id"], "node", "-e",
                         (HERE / "verify-staging-storage.cjs").read_text(), data=json.dumps(controls).encode())
        require(result.endswith("Staging storage acceptance passed"), "storage acceptance failed")
        for line in result.splitlines():
            if re.fullmatch(r"Retained synthetic verification probe staging-storage-check/[a-f0-9-]{36}\.bin", line):
                print(line, file=sys.stderr)
        current(identity, proof, raw)
    if stage == "publish":
        publish(raw, sha, image, identity, proof)
    return identity


def verify_lock(fd, path):
    # Reassert on the inherited open file description. A separately opened descriptor
    # cannot acquire this lock while the deployment shell owns it.
    require(os.path.samestat(os.fstat(fd), os.stat(path)), "wrong lock")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


if __name__ == "__main__":
    try:
        verify_lock(9, "/run/lock/kamooni-staging-docker.lock")
        if sys.argv[1:] == ["window"]:
            quiet_window()
            sys.exit(0)
        pin = None if sys.argv[1] == "before" else sys.stdin.readline().strip()
        print(gate(*sys.argv[1:], pin=pin))
    except Exception:
        sys.exit("Staging release gate failed. Check protected evidence, attempt history, ledger, identities and storage privately.")
