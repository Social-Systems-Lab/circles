"""Private run-plan validation and adapters for the retained November 29 tools."""

import ast
import hashlib
import json
from pathlib import Path
import re
import shlex
import stat
import subprocess

HEX64 = r"[a-f0-9]{64}"
UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
SCRIPT_HASHES = {
    "transfer.sh": "96ed79936301cdeb8d1c645cabe2021dd1f4b7c67d61824c91e5f4cde0d21e3b",
    "unseal.sh": "ce1718869a9365e4524c9e4c5cf1504f863c9d1c04d52ee3c458848b93d5d088",
    "verify.sh": "0059bbd4dee60732544897699e685b4744de38c2abad21b0a7d5c800d438b15e",
}
CHECKS = (
    "isolated", "mongo", "app_did_volume", "user_did_volume", "minio",
    "recovery_config", "existing_did_login", "chat_and_private_attachment",
)


class Stop(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Stop(message)


def match(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def validate_plan(plan):
    rules = {
        "snapshot_id": HEX64,
        "recovery_fingerprint": HEX64,
        "receiver_fingerprint": r"(?:[A-F0-9]{2}:){31}[A-F0-9]{2}",
        "recovery_hostname": r"kamooni-recovery-[a-z0-9-]{3,42}",
        "receiver_dir": r"/run/kamooni-recovery-[a-zA-Z0-9-]{4,52}",
        "app_sha": r"[a-f0-9]{40}",
        "mongo_digest": r"mongo@sha256:" + HEX64,
        "minio_digest": r"minio/minio@sha256:" + HEX64,
        "images_sha256": HEX64,
        "deployment_id": r"[A-Za-z0-9_-]{1,120}",
        "verified_by": r"[A-Za-z0-9_.@-]{1,80}",
        "production_ssh": r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{1,90}",
        "recovery_ssh": r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{1,90}",
        "cloud": r"[A-Za-z0-9_.-]{1,80}",
        "project_id": r"[a-f0-9]{32}",
        "server_id": UUID,
        "account_email": r"[^\s@]{1,128}@[^\s@]{1,125}",
        "account_did": HEX64,
        "chat_id": r"[a-f0-9]{24}",
        "message_id": r"[a-f0-9]{24}",
        "attachment_path": r"(?:/private-media/[a-f0-9]{24}|/verification-attachments/[a-f0-9]{24}/[0-9]{1,4})",
    }
    require(set(plan) == set(rules) | {"image_ids", "volume_ids", "port_ids", "historical_missing_dids_sha256"},
            "Run plan has missing or unexpected fields.")
    for key, pattern in rules.items():
        require(match(plan[key], pattern), f"Invalid run-plan field: {key}.")
    require(plan["production_ssh"] != plan["recovery_ssh"], "SSH targets must be distinct.")
    for key in ("volume_ids", "port_ids"):
        ids = plan[key]
        require(isinstance(ids, list) and ids and all(match(value, UUID) for value in ids)
                and len(set(ids)) == len(ids), f"Invalid cloud resource ID list: {key}.")
    images = plan["image_ids"]
    require(isinstance(images, dict) and set(images) == {"mongo", "minio", "app", "browser"}
            and all(match(value, "sha256:" + HEX64) for value in images.values())
            and len(set(images.values())) == len(images), "Invalid pinned image ID set.")
    missing = plan["historical_missing_dids_sha256"]
    require(missing is None or match(missing, HEX64), "Invalid historical DID inventory digest.")
    return plan


def run_path(plan):
    return Path("/var/tmp") / ("kamooni-recovery-" + plan["snapshot_id"][:16])


def reviewed_script(name, raw):
    require(hashlib.sha256(raw).hexdigest() == SCRIPT_HASHES[name],
            f"The retained {name} differs from the reviewed source.")
    return raw.decode("utf-8")


def ssh_args(plan, config, recovery=True):
    return [
        "ssh", "-F", str(config), "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes",
        "-o", "PermitLocalCommand=no", "-o", "ControlMaster=no",
        "-o", "ControlPath=none", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=30",
        "-o", "ServerAliveCountMax=6", plan["recovery_ssh" if recovery else "production_ssh"],
    ]


def embedded_python(script):
    body = script.split("<<'PY'\n", 1)[1].removesuffix("PY\n")
    # Parse the entire body so a changed delimiter cannot silently truncate it.
    ast.parse(body)
    return body


def render_transfer(script, plan, config):
    lines = script.splitlines(keepends=True)
    first = next(i for i, line in enumerate(lines) if line.startswith("snapshot="))
    last = next(i for i, line in enumerate(lines) if line.startswith("die()"))
    fields = {
        "snapshot": plan["snapshot_id"],
        "expected_fingerprint": plan["receiver_fingerprint"],
        "recovery_dir": str(run_path(plan)),
        "receiver_cert": plan["receiver_dir"] + "/receiver.crt",
        "recovery_key": str(config),  # The retained preflight checks this file is readable.
    }
    preamble = "".join(f"{key}={shlex.quote(value)}\n" for key, value in fields.items())
    preamble += f"production=({shlex.join(ssh_args(plan, config, False))})\n"
    preamble += f"recovery=({shlex.join(ssh_args(plan, config))})\n\n"
    return ("".join(lines[:first]) + preamble + "".join(lines[last:])).replace(
        "kamooni-recovery-20261127", plan["recovery_hostname"]
    )


def render_unseal(script, plan):
    body = embedded_python(script)
    values = {
        "SNAPSHOT": plan["snapshot_id"], "ROOT": str(run_path(plan)), "KEY_DIR": plan["receiver_dir"],
        "FINGERPRINT": plan["receiver_fingerprint"], "MONGO_IMAGE": plan["mongo_digest"],
        "MINIO_IMAGE": plan["minio_digest"], "BACKUP_SHA": plan["app_sha"],
    }
    for key, value in values.items():
        expression = repr(value)
        if key in {"ROOT", "KEY_DIR"}:
            expression = f"Path({expression})"
        body, count = re.subn(rf"(?m)^{key} = .*\n", lambda _: f"{key} = {expression}\n", body)
        require(count == 1, "Unexpected retained unseal configuration format.")
    return body.replace("kamooni-recovery-20261127", plan["recovery_hostname"])


def verifier_functions(script, values):
    # Load only reviewed definitions and imports. The dated VM, baseline snapshot,
    # image constants and top-level entrypoint are deliberately excluded.
    tree = ast.parse(embedded_python(script))
    tree.body = [node for node in tree.body if isinstance(
        node, (ast.Import, ast.ImportFrom, ast.FunctionDef, ast.ClassDef)
    )]
    did_checks = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "check_dids"]
    require(len(did_checks) == 1,
            "Retained component verifier lacks its expected checks.")
    # Export the manifest value checked by the pinned verifier, without rereading it for the receipt.
    did_checks[0].body.append(ast.Return(value=ast.Name(id="manifest", ctx=ast.Load())))
    ast.fix_missing_locations(tree)
    exec(compile(tree, "<reviewed component verifier>", "exec"), values)
    return values


def local_json(cmd):
    result = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=60)
    require(result.returncode == 0, "Cloud resource inspection failed.")
    return json.loads(result.stdout)
