"""Runs as root on the disposable Linux guest. Loaded with common.py over SSH."""

import datetime as dt
import hashlib
import json
import os
import signal
import socket
import stat
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

from common import HEX64, Stop, match, require, reviewed_script, run_path, validate_plan, verifier_functions

ORIGIN = "http://localhost:3000"
APP = "ops01-recovered-app"
ANCHOR = "ops01-loopback"


def command(args, *, data=None, env=None, timeout=90, check=True):
    result = subprocess.run(args, input=data, stdin=subprocess.DEVNULL if data is None else None,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env=env, timeout=timeout)
    require(not check or result.returncode == 0, "An isolated recovery command failed.")
    return result


def inspect(command_prefix, name):
    result = command([*command_prefix, "inspect", "--type", "container", name])
    container, = json.loads(result.stdout)
    return container


def verify_namespace(pid):
    require(isinstance(pid, int) and pid > 0, "Recovery process is unavailable.")
    namespace = os.readlink(f"/proc/{pid}/ns/net")
    require(namespace != os.readlink("/proc/self/ns/net"), "Recovery is sharing the host network.")
    prefix = ["nsenter", "-t", str(pid), "-n", "ip", "-j"]
    interfaces = json.loads(command([*prefix, "address", "show"]).stdout)
    require([link["ifname"] for link in interfaces] == ["lo"]
            and all(addr["local"] in {"127.0.0.1", "::1"} for addr in interfaces[0].get("addr_info", [])),
            "Recovery network has a non-loopback interface or address.")
    for family in ("-4", "-6"):
        routes = json.loads(command([*prefix, family, "route", "show", "table", "all"]).stdout)
        require(all(route.get("dev") == "lo" and route.get("dst") != "default" for route in routes),
                "Recovery network has an outgoing route.")
    return namespace


def verify_container(container, mode):
    host = container["HostConfig"]
    require(host["NetworkMode"] == mode and not host["PortBindings"] and not host["PublishAllPorts"]
            and not host["Privileged"] and not host.get("PidMode") and host.get("IpcMode") != "host"
            and (host.get("RestartPolicy") or {}).get("Name") in {"", "no"},
            "Recovery container has unsafe host integration.")
    require(not any(mount["Destination"].endswith(".sock") for mount in container["Mounts"]),
            "Recovery container has a mounted socket.")


def verify_app_mounts(container, work):
    mounts = {mount["Destination"]: (mount["Source"], mount["RW"]) for mount in container["Mounts"]
              if mount["Type"] == "bind"}
    require(mounts == {"/circles": (str(work / "app-data"), False),
                       "/circles/users": (str(work / "user-data"), False)},
            "Both restored DID volumes must be mounted read-only.")


def start_application(prefix, image, options, anchor_pid, namespace, shared_mode, work, mount, env):
    def check_anchor():
        require(verify_namespace(anchor_pid) == namespace, "Recovery anchor changed before app start.")

    check_anchor()
    command([*prefix, "create", *options, "--name", APP, "--tmpfs", "/app/.next/cache",
             "--mount", mount(work / "app-data", "/circles", True),
             "--mount", mount(work / "user-data", "/circles/users", True),
             *docker_env_args(env), image], env=supplied_env(env))
    app = inspect(prefix, APP)
    verify_container(app, shared_mode)
    verify_app_mounts(app, work)
    check_anchor()
    command([*prefix, "start", APP])


def assert_guest(plan):
    require(os.geteuid() == 0 and os.uname().nodename.split(".")[0] == plan["recovery_hostname"],
            "Recovery worker is outside the approved guest.")
    machine = Path("/sys/class/dmi/id/product_uuid").read_text().strip().lower()
    require(machine == plan["server_id"], "Recovery guest UUID does not match the approved server.")


def configure_daemon(directory, unit):
    socket = f"unix://{directory}/docker.sock"
    values = {
        "hosts": [socket], "group": "root", "data-root": str(directory / "docker-data"),
        "exec-root": str(directory / "docker-exec"), "pidfile": str(directory / "dockerd.pid"),
        "bridge": "none", "iptables": False, "ip6tables": False, "ip-forward": False,
        "ip-masq": False, "userland-proxy": False, "features": {"containerd-snapshotter": True},
        "log-driver": "local", "log-opts": {"max-size": "8m", "max-file": "2"},
    }
    (directory / "docker.json").write_text(json.dumps(values))
    return {
        "DAEMON_WORK": directory, "UNIT": unit, "DOCKER": ("docker", "--host", socket),
        "MANIFESTS": {},
    }


def assert_selected_account(plan, evidence, work):
    matches = [item for item in evidence["dids"] if item["did"] == plan["account_did"]]
    require(len(matches) == 1 and (work / "user-data" / plan["account_did"]).is_dir(),
            "The approved account does not have restored credentials.")
    return evidence["serverDid"]


def check_historical_gaps(plan, evidence, work):
    missing = sorted(item["did"] for item in evidence["dids"]
                     if match(item["did"], HEX64) and not os.path.lexists(work / "user-data" / item["did"]))
    digest = hashlib.sha256("".join(f"{did}\n" for did in missing).encode()).hexdigest()
    require((not missing and plan["historical_missing_dids_sha256"] is None)
            or digest == plan["historical_missing_dids_sha256"],
            "Restored missing-DID inventory differs from the reviewed historical inventory.")
    return set(missing)


def signing_pair_receipt_value(verified_manifest):
    dispositions = {
        "server_did_signing_pair=absent": "absent_preserved_original_did",
        "server_did_signing_pair=present": "original_verified",
    }
    require(isinstance(verified_manifest, str) and verified_manifest in dispositions,
            "Server signing-key disposition was not verified.")
    return dispositions[verified_manifest]


def app_environment(settings, jwt):
    login = settings["mongo_login"]
    username = quote(login["username"], safe="")
    password = quote(login["password"], safe="")
    return {
        "NODE_ENV": "production", "APP_DIR": "/circles",
        "HOSTNAME": "127.0.0.1", "PORT": "3000", "CIRCLES_URL": ORIGIN,
        "MONGODB_URI": f"mongodb://{username}:{password}@127.0.0.1:27017/circles?authSource={login['authDb']}",
        "CIRCLES_MONGODB_DATABASE": "circles", "NEXT_PUBLIC_CHAT_PROVIDER": "mongo",
        "CIRCLES_JWT_SECRET": jwt, "CIRCLES_COOKIE_SECURE": "false", "VDB_ENABLED": "false",
        "MINIO_HOST": "127.0.0.1", "MINIO_PORT": "9000",
        "MINIO_ROOT_USERNAME": settings["MINIO_ROOT_USERNAME"],
        "MINIO_ROOT_PASSWORD": settings["MINIO_ROOT_PASSWORD"],
        "PENDING_REGISTRATION_ENABLED": "false", "PENDING_REGISTRATION_JOURNEY_READY": "false",
        "EMAIL_TRANSPORT": "postmark", "POSTMARK_API_TOKEN": "", "POSTMARK_SENDER_EMAIL": "",
        "TELEGRAM_BOT_TOKEN": "", "TELEGRAM_BOT_USERNAME": "", "TELEGRAM_WEBHOOK_SECRET": "",
        "CRON_SECRET": "", "CIRCLES_REGISTRY_URL": "",
    }


def supplied_env(values):
    return {**{key: os.environ[key] for key in ("PATH", "LANG") if key in os.environ}, **values}


def docker_env_args(values):
    return [argument for key in values for argument in ("--env", key)]


def image_bundle(prefix, plan, path):
    require(stat.S_ISREG(path.lstat().st_mode) and path.stat().st_uid == 0
            and stat.S_IMODE(path.stat().st_mode) == 0o600, "Image bundle must be a private root-owned file.")
    with path.open("rb") as handle:
        require(hashlib.file_digest(handle, "sha256").hexdigest() == plan["images_sha256"],
                "Image bundle checksum differs from the approved plan.")
    command([*prefix, "load", "--input", str(path)], timeout=600)
    for image in plan["image_ids"].values():
        response = command([*prefix, "image", "inspect", "--format", "{{.Id}} {{.Os}}", image])
        require(response.stdout.decode().strip() == f"{image} linux", "Approved Linux image identity was not loaded.")


def verify_restored_identity(prefix, plan, settings, mongo, server_did):
    payload = {**settings["mongo_login"], "email": plan["account_email"],
               "did": plan["account_did"], "serverDid": server_did}
    code = "const p = " + json.dumps(payload) + ";\n" + """
const auth = db.getSiblingDB(p.authDb);
auth.auth(p.username, p.password);
if (!auth.runCommand({connectionStatus:1}).authInfo.authenticatedUsers.some(u => u.user === p.username)) quit(1);
const app = db.getSiblingDB("circles");
const account = app.circles.find({email:p.email}).collation({locale:"en",strength:2}).limit(2).toArray();
const settings = app.serverSettings.findOne({});
if (account.length !== 1 || account[0].did !== p.did ||
    settings?.did !== p.serverDid || !settings?.defaultCircleId) quit(2);
const pendingId = account[0].metadata?.pendingRegistrationId;
if (typeof pendingId === "string") {
    const pending = app.pendingRegistrations.findOne({_id:ObjectId(pendingId)});
    if (account[0].metadata?.pendingRegistrationFinalizationVersion !== 1 ||
        (pending && (pending.status !== "provisioned" ||
          pending.accountDid !== p.did || pending.accountId !== String(account[0]._id)))) quit(3);
}
quit(0);
"""
    command([*prefix, "exec", "-i", mongo, "mongosh", "--norc", "--quiet", "--host", "127.0.0.1",
             "--file", "/dev/stdin"], data=code.encode())


def run_worker(plan, legacy, password):
    assert_guest(plan)
    os.umask(0o077)
    root = run_path(plan)
    work = root / "functional-restore"
    require(stat.S_ISDIR(root.lstat().st_mode) and root.stat().st_uid == 0
            and stat.S_IMODE(root.stat().st_mode) == 0o700, "Recovery data directory is not private.")
    work.mkdir(mode=0o700)  # Never replace an earlier run.
    daemon_dir = work / "runtime"
    daemon_dir.mkdir(mode=0o700)
    unit = "kamooni-ops01-" + plan["snapshot_id"][:16]
    config = configure_daemon(daemon_dir, unit)
    prefix = config["DOCKER"]
    mongo, minio = "ops01-restored-mongo", "ops01-restored-minio"
    helpers = verifier_functions(legacy, {
        **config, "ROOT": root, "BACKUP": root / "set", "WORK": work, "LOG": work / "operations.log",
        "APP": "root/circles/circles/circles", "ENV": "root/circles/circles/circles/.env",
        "ENV_TARGET": "home/ubuntu/migration-export/.env", "DEPLOYMENT": plan["deployment_id"],
        "MONGO": mongo, "MINIO": minio,
    })
    try:
        global phase
        phase = "private runtime"
        helpers["restart_private_daemon"]()
        image_bundle(prefix, plan, Path("/var/tmp") / ("kamooni-recovery-images-" + plan["snapshot_id"][:16] + ".tar"))
        helpers["MANIFESTS"] = plan["image_ids"]

        command([*prefix, "run", "-d", "--pull=never", "--restart=no", "--network=none",
                 "--cap-drop=ALL", "--security-opt=no-new-privileges", "--name", ANCHOR,
                 "--entrypoint", "sleep", plan["image_ids"]["mongo"], "infinity"])
        anchor = inspect(prefix, ANCHOR)
        verify_container(anchor, "none")
        namespace = verify_namespace(anchor["State"]["Pid"])
        shared_mode = f"container:{anchor['Id']}"

        def check_container(name):
            container = inspect(prefix, name)
            verify_container(container, shared_mode)
            pid = container["State"]["Pid"]
            require(verify_namespace(pid) == namespace, "Recovery service left the verified loopback namespace.")
            return pid

        def legacy_docker(*args, **kwargs):
            if args[0] == "run":
                require("--network=none" in args, "Unreviewed retained service invocation.")
                require(verify_namespace(anchor["State"]["Pid"]) == namespace, "Recovery anchor changed.")
                args = tuple(f"--network={shared_mode}" if arg == "--network=none" else arg for arg in args)
            return helpers["command"](*prefix, *args, **kwargs)

        helpers["docker"] = legacy_docker
        helpers["isolated_pid"] = check_container
        phase = "component restore"
        for name in ("config", "app-data", "user-data", "minio"):
            helpers["extract"](name)
        helpers["config_settings"]()
        settings = helpers["recovery_settings"]()
        for name in ("mongo-data", "mongo-configdb"):
            (work / name).mkdir()
        helpers["start_mongo"](False)
        command([*prefix, "exec", mongo, "mongorestore", "--host", "127.0.0.1:27017",
                 "--gzip", "--stopOnError", "/restore"], timeout=900)
        command([*prefix, "stop", mongo])
        command([*prefix, "rm", mongo])
        helpers["start_mongo"](True)
        evidence = helpers["check_mongo"](settings)
        server_did = assert_selected_account(plan, evidence, work)
        missing = check_historical_gaps(plan, evidence, work)
        helpers["check_dids"](evidence, missing)
        helpers["verify_minio"](helpers["recovered_minio_settings"]())
        verify_restored_identity(prefix, plan, settings, mongo, server_did)
        phase = "isolated application and browser"
        jwt = os.urandom(32).hex()
        env = app_environment(settings, jwt)
        options = ["--pull=never", "--restart=no", f"--network={shared_mode}", "--cap-drop=ALL",
                   "--security-opt=no-new-privileges", "--read-only", "--tmpfs", "/tmp", "--log-driver=none"]
        start_application(prefix, plan["image_ids"]["app"], options, anchor["State"]["Pid"], namespace,
                          shared_mode, work, helpers["mount"], env)
        check_container(APP)
        browser_fixture = {key: plan[key] for key in ("account_email", "account_did", "chat_id",
                                                       "message_id", "attachment_path", "app_sha")}
        browser_fixture.update(password=password, jwt=jwt)
        response = command([*prefix, "run", "--rm", "-i", *options, "--shm-size=256m",
                            plan["image_ids"]["browser"]], data=json.dumps(browser_fixture).encode(), timeout=180)
        require(response.stdout.strip() == b"OPS01_FUNCTIONAL_PASS", "Browser verification did not pass.")
        verify_restored_identity(prefix, plan, settings, mongo, server_did)
        signing_pair = signing_pair_receipt_value(helpers["check_dids"](evidence, missing))
        completed = dt.datetime.now(dt.timezone.utc).isoformat()
        return {"completed_at": completed, "server_signing_pair": signing_pair}
    finally:
        command(["systemctl", "stop", unit], check=False, timeout=60)
        state = command(["systemctl", "show", "--property=ActiveState", "--value", unit], check=False)
        require(state.returncode == 0 and state.stdout.strip() == b"inactive",
                "Private recovery daemon shutdown is unverified.")
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(2)
            try:
                connection.connect(str(daemon_dir / "docker.sock"))
            except (FileNotFoundError, ConnectionRefusedError):
                pass
            else:
                raise Stop("Private recovery Docker socket is still accepting connections.")


if __name__ == "__main__":
    def interrupt(*_):
        raise Stop("Recovery interrupted.")

    signal.signal(signal.SIGTERM, interrupt)
    phase = "guest preflight"
    try:
        payload = json.load(sys.stdin)
        plan = validate_plan(payload["plan"])
        legacy = reviewed_script("verify.sh", payload["retained_verify"].encode())
        print("OPS01_RESULT " + json.dumps(run_worker(plan, legacy, payload["password"])), flush=True)
    except (Exception, KeyboardInterrupt):
        print("OPS01_FAILURE " + phase, flush=True)
        sys.exit(1)
