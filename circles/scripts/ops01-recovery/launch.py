#!/usr/bin/env python3
"""Local recovery controller. The validate command has no network side effects."""

import argparse
import datetime as dt
import getpass
import json
import math
import os
from pathlib import Path
import shlex
import signal
import stat
import subprocess
import sys
import time

from common import (
    CHECKS, HEX64, Stop, embedded_python, local_json, match, render_transfer,
    render_unseal, require, reviewed_script, ssh_args, validate_plan,
)

HERE = Path(__file__).resolve().parent
CONFIRMATION = "RUN_AND_DELETE_APPROVED_RECOVERY_VM"


def protected(path, directory=False):
    meta = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(meta.st_mode) and meta.st_uid == os.geteuid() and meta.st_mode & 0o077 == 0,
            "Recovery input or output is outside private operator storage.")
    return path


def load_inputs(args):
    plan = validate_plan(json.loads(protected(args.plan).read_text()))
    config = protected(args.ssh_config).resolve()
    originals = {name: reviewed_script(name, protected(args.retained / name).read_bytes())
                 for name in ("transfer.sh", "unseal.sh", "verify.sh")}
    transfer = render_transfer(originals["transfer.sh"], plan, config)
    unseal = render_unseal(originals["unseal.sh"], plan)
    result = subprocess.run(["bash", "-n"], input=transfer, text=True, capture_output=True)
    require(result.returncode == 0, "Rendered transfer syntax is invalid.")
    compile(unseal, "<parameterised unseal>", "exec")
    embedded_python(originals["verify.sh"])
    return plan, config, originals["verify.sh"], transfer, unseal


def cloud_args(plan):
    return ["openstack", "--os-cloud", plan["cloud"]]


def listed_ids(plan, resource, *filters):
    rows = local_json([*cloud_args(plan), *resource.split(), "list", *filters, "-f", "json", "-c", "ID"])
    require(isinstance(rows, list), "Cloud inventory response is invalid.")
    return {row["ID"] for row in rows}


def cloud_command(plan, *args):
    result = subprocess.run([*cloud_args(plan), *args], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
    require(result.returncode == 0, "Cloud operations failed. Inspect the approved resources before retrying.")


def properties_match(resource, plan):
    properties = resource.get("properties")
    return isinstance(properties, dict) and properties.get("ops01_snapshot") == plan["snapshot_id"]


def check_cloud(plan, *, expect_server):
    base = cloud_args(plan)
    project = local_json([*base, "token", "issue", "-f", "json", "-c", "project_id"])
    require(project["project_id"] == plan["project_id"], "Cloud credential targets a different project.")
    server_id = plan["server_id"]
    server_present = server_id in listed_ids(plan, "server")
    require(server_present or not expect_server, "The approved disposable server is absent.")
    ports = set()
    if server_present:
        server = local_json([*base, "server", "show", server_id, "-f", "json"])
        require(server["id"] == server_id and server["name"] == plan["recovery_hostname"]
                and server["project_id"] == plan["project_id"] and properties_match(server, plan),
                "Cloud server is not owned by this recovery run.")
        require({volume["id"] for volume in server["volumes_attached"]} == set(plan["volume_ids"]),
                "The server's volume inventory differs from the approved encrypted volumes.")
        ports = listed_ids(plan, "port", "--server", server_id)
        require(ports == set(plan["port_ids"]), "Recovery management ports do not match the plan.")
        for port in ports:
            require(not listed_ids(plan, "floating ip", "--port", port), "A recovery port has a floating IP.")
    volumes = set(plan["volume_ids"]) & listed_ids(plan, "volume")
    require(not expect_server or volumes == set(plan["volume_ids"]), "An approved encrypted volume is absent.")
    for volume in volumes:
        details = local_json([*base, "volume", "show", volume, "-f", "json"])
        expected_attachments = {server_id} if server_present and expect_server else set()
        attachments = {item["server_id"] for item in details["attachments"]}
        require(details["id"] == volume and details["encrypted"] is True and properties_match(details, plan)
                and attachments <= {server_id} and expected_attachments <= attachments,
                "Cloud volume ownership, encryption, or attachment is unverified.")
    return server_present, volumes, ports


def wait_absent(plan, resource, expected):
    for _ in range(40):
        if not expected & listed_ids(plan, resource):
            return
        time.sleep(3)
    raise Stop(f"Deletion of an approved {resource} was not confirmed.")


def teardown(plan):
    present, volumes, _ = check_cloud(plan, expect_server=False)
    server = plan["server_id"]
    if present:
        cloud_command(plan, "server", "delete", server)
        wait_absent(plan, "server", {server})
    wait_absent(plan, "port", set(plan["port_ids"]))
    # Nova may already have deleted boot volumes marked delete-on-termination.
    _, remaining, _ = check_cloud(plan, expect_server=False)
    for volume in sorted(volumes & remaining):
        cloud_command(plan, "volume", "delete", volume)
    wait_absent(plan, "volume", set(plan["volume_ids"]))


def remote_python(plan, config, source, *, payload=None, timeout=1800, capture=False):
    # Credentials and the private fixture are carried only in the SSH stdin payload.
    cmd = [*ssh_args(plan, config), shlex.join(["sudo", "-n", "python3", "-I", "-c", source])]
    result = subprocess.run(cmd, input=payload, stdin=subprocess.DEVNULL if payload is None else None,
                            stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.DEVNULL if capture else None, timeout=timeout, check=False)
    if result.returncode != 0 and capture:
        for stage in ("guest preflight", "private runtime", "component restore", "isolated application and browser"):
            if f"OPS01_FAILURE {stage}".encode() in result.stdout.splitlines():
                raise Stop(f"Recovery verification failed during {stage}.")
    require(result.returncode == 0, "A recovery guest step failed.")
    return result.stdout


def worker_source():
    common = (HERE / "common.py").read_text()
    worker = (HERE / "worker.py").read_text()
    return (
        "import sys, types\n"
        "module = types.ModuleType('common')\n"
        "sys.modules['common'] = module\n"
        f"exec({common!r}, module.__dict__)\n"
        f"exec({worker!r})"
    )


def verify_probe(plan, path):
    record, observed = read_probe(path)
    require(record["snapshot_id"] == plan["snapshot_id"]
            and record["recovery_fingerprint"] == plan["recovery_fingerprint"]
            and match(record["serving_sha"], r"[a-f0-9]{40}")
            and observed.tzinfo is not None and observed <= dt.datetime.now(dt.timezone.utc),
            "The protected pre-cutover probe does not match the selected snapshot and fingerprint.")
    return observed


def read_probe(path):
    record = json.loads(protected(path).read_text())
    observed = dt.datetime.fromisoformat(record["observed_at"])
    require(observed.tzinfo is not None and observed <= dt.datetime.now(dt.timezone.utc),
            "The fingerprint probe timestamp is invalid.")
    require(match(record["snapshot_id"], HEX64) and match(record["recovery_fingerprint"], HEX64),
            "The fingerprint probe metadata is invalid.")
    return record, observed


def compare_probes(plan, before, after, sha):
    earlier = verify_probe(plan, before)
    later, observed = read_probe(after)
    require(match(sha, r"[a-f0-9]{40}") and later["serving_sha"] == sha and observed >= earlier
            and later["recovery_fingerprint"] == plan["recovery_fingerprint"],
            "The expected cutover SHA or recovery fingerprint could not be confirmed.")


def verify_guest(plan, config):
    source = """
import json, os, pathlib, sys
plan = json.load(sys.stdin)
actual = pathlib.Path("/sys/class/dmi/id/product_uuid").read_text().strip().lower()
sys.exit(0 if os.geteuid() == 0 and actual == plan["server_id"]
         and os.uname().nodename.split(".")[0] == plan["recovery_hostname"] else 1)
"""
    guest = {key: plan[key] for key in ("server_id", "recovery_hostname")}
    remote_python(plan, config, source, payload=json.dumps(guest).encode(), timeout=30, capture=True)


def write_receipt(path, receipt):
    protected(path.parent, directory=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    with os.fdopen(os.open(path, flags, 0o600), "w") as handle:
        json.dump(receipt, handle, indent=2)
        handle.write("\n")


def run(args, plan, config, legacy, transfer, unseal):
    protected(args.receipt.parent, directory=True)
    require(not os.path.lexists(args.receipt), "A receipt already exists and was left intact.")
    require(sys.stdin.isatty() and sys.stderr.isatty(), "An interactive private terminal is required.")
    require(input(f"Type {CONFIRMATION} to execute the approved restore and teardown: ") == CONFIRMATION,
            "Recovery execution confirmation did not match.")
    verify_probe(plan, args.probe)
    check_cloud(plan, expect_server=True)
    verify_guest(plan, config)
    try:
        password = getpass.getpass("Existing rehearsal account password: ")
        require(0 < len(password) <= 512, "An existing account password is required.")
        start = time.monotonic()
        session_env = {key: os.environ[key] for key in ("PATH", "HOME", "SSH_AUTH_SOCK", "LANG") if key in os.environ}
        result = subprocess.run(["bash", "-s"], input=transfer, text=True, env=session_env, timeout=3600, check=False)
        require(result.returncode == 0, "Encrypted snapshot transfer failed.")
        remote_python(plan, config, unseal)
        data = json.dumps({"plan": plan, "retained_verify": legacy, "password": password}).encode()
        output = remote_python(plan, config, worker_source(), payload=data, timeout=5400, capture=True)
        lines = [line.removeprefix(b"OPS01_RESULT ") for line in output.splitlines()
                 if line.startswith(b"OPS01_RESULT ")]
        result, = map(json.loads, lines)
        completion = dt.datetime.fromisoformat(result["completed_at"])
        require(completion.tzinfo is not None and completion <= dt.datetime.now(dt.timezone.utc)
                and result["server_signing_pair"] in {
            "absent_preserved_original_did", "original_verified",
        }, "Recovery completion record is invalid.")
        minutes = max(1, math.ceil((time.monotonic() - start) / 60))
    finally:
        teardown(plan)
        print("Approved recovery server, volumes and attached management ports removed.")
    receipt = {
        "snapshot_id": plan["snapshot_id"], "recovery_fingerprint": plan["recovery_fingerprint"],
        "completed_at": completion.isoformat(), "verified_by": plan["verified_by"],
        "restore_minutes": minutes, "server_signing_pair": result["server_signing_pair"],
        "checks": dict.fromkeys(CHECKS, True),
    }
    write_receipt(args.receipt, receipt)
    print("OPS01 receipt recorded in protected operator storage.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("validate", "run", "teardown", "compare"))
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--ssh-config", type=Path)
    parser.add_argument("--retained", type=Path)
    parser.add_argument("--receipt", type=Path)
    parser.add_argument("--probe", type=Path)
    parser.add_argument("--post-probe", type=Path)
    parser.add_argument("--serving-sha")
    args = parser.parse_args()
    if args.action == "compare":
        require(args.probe and args.post_probe and args.serving_sha, "Both probes and the expected serving SHA are required.")
        plan = validate_plan(json.loads(protected(args.plan).read_text()))
        compare_probes(plan, args.probe, args.post_probe, args.serving_sha)
        print("Expected post-cutover SHA and unchanged recovery fingerprint verified.")
        return
    if args.action == "teardown":
        plan = validate_plan(json.loads(protected(args.plan).read_text()))
        require(sys.stdin.isatty() and input("Type DELETE_APPROVED_RECOVERY_VM to verify teardown: ")
                == "DELETE_APPROVED_RECOVERY_VM", "Teardown confirmation did not match.")
        teardown(plan)
        print("Approved recovery server, volumes and ports are absent.")
        return
    require(args.ssh_config and args.retained, "SSH config and retained-script directory are required.")
    inputs = load_inputs(args)
    if args.action == "validate":
        print("Private run plan, retained source hashes and rendered syntax passed. No network calls were made.")
    else:
        require(args.receipt and args.probe, "A new protected receipt path and pre-cutover probe are required.")
        run(args, *inputs)


if __name__ == "__main__":
    def interrupt(*_):
        raise Stop("Recovery interrupted. Use the approved teardown mode if removal was not verified.")

    for event in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(event, interrupt)
    try:
        main()
    except Stop as error:
        sys.exit(str(error))
    except (Exception, KeyboardInterrupt):
        sys.exit("Recovery did not complete. No receipt was issued for this run.")
