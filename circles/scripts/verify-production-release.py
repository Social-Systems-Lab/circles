#!/usr/bin/env python3
"""Fail-closed validation for OPS01. Inputs can contain private host metadata."""

import datetime as dt
import json
import os
from pathlib import Path
import re
import socket
import stat
import sys

SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[a-f0-9]{64}")
RUN_TAG = re.compile(r"kamooni-([0-9]{8}T[0-9]{6}Z)\.[A-Za-z0-9]{8}")
REPO = "Social-Systems-Lab/circles"
APPROVALS = Path("/root/circles/release-approvals")
REHEARSAL_CHECKS = {
    "isolated", "mongo", "app_did_volume", "user_did_volume", "minio",
    "recovery_config", "existing_did_login", "chat_and_private_attachment",
}
PROTECTED_APP_PATH = re.compile(
    r"(^|/)(auth|onboarding|signup|login|register|registration|cron|admin|access|"
    r"permissions?|security|migrations?|storage|upload|email|payments?|billing|stripe|db|schema|"
    r"qdrant|vector|secrets?|did)(/|[.-]|$)"
    r"|[-_]did(?:[-_.]|$)|(^|/)\(auth\)(/|$)"
    r"|(^|/)[^/]*(password|postmark|watchdog|session|middleware|database|mongod)[^/]*",
    re.IGNORECASE,
)


def require(condition):
    if not condition:
        raise ValueError("verification failed")


def require_private_directory(path):
    directory = path.lstat()
    require(directory.st_uid == 0 and stat.S_ISDIR(directory.st_mode))
    require(stat.S_IMODE(directory.st_mode) == 0o700)


def private_json(path):
    path = Path(path)
    require_private_directory(path.parent)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        metadata = os.fstat(handle.fileno())
        require(metadata.st_uid == 0 and stat.S_ISREG(metadata.st_mode))
        require(stat.S_IMODE(metadata.st_mode) in (0o400, 0o600) and metadata.st_nlink == 1)
        return json.load(handle)


def record_routine_approval():
    require(os.geteuid() == 0 and socket.gethostname().split(".")[0] == "kamooniorg")
    require(sys.stdin.isatty() and sys.stdout.isatty())
    require_private_directory(APPROVALS)
    candidate = input("Approved candidate full SHA: ").strip()
    serving = input("Currently serving full SHA: ").strip()
    approver = input("Release approver: ").strip()
    approval = dict(candidate_sha=candidate, serving_sha=serving, classification="routine",
                    approved_by=approver, production_approved=True)
    verify_approval(approval, candidate, serving, "routine")
    print(f"Routine production release {serving} -> {candidate}")
    require(input("Type APPROVE_ROUTINE_RELEASE to record production approval: ") == "APPROVE_ROUTINE_RELEASE")
    with os.fdopen(os.open(APPROVALS / f"{candidate}.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as handle:
        json.dump(approval, handle)
        handle.write("\n")
    print("Routine approval recorded.")


def verify_approval(record, candidate, serving, classification, scope=None):
    require(SHA.fullmatch(candidate) and SHA.fullmatch(serving) and candidate != serving)
    require(record["candidate_sha"] == candidate and record["serving_sha"] == serving)
    require(record["classification"] == classification)
    require(re.fullmatch(r"[A-Za-z0-9_.@-]{1,80}", record["approved_by"]))
    require(record["production_approved"] is True)
    if scope is not None:
        require(record["scope"] == scope)


def verify_index_approval(record, candidate, serving, now):
    verify_approval(record, candidate, serving, "sensitive", "pending-registration-audit-time-index")
    require(now - dt.timedelta(hours=24) <= timestamp(record["index_measured_at"]) <= now)
    require(DIGEST.fullmatch(record["release_backup_id"]))
    limits = [record[key] for key in ("index_max_documents", "index_max_storage_bytes", "index_min_free_bytes")]
    require(all(type(value) is int and 0 <= value < 2**53 for value in limits))
    require(limits[2] > 0)
    return limits


def verify_routine_paths(paths):
    require(paths)
    for path in paths:
        require(path and not PROTECTED_APP_PATH.search(path) and not re.search(r"[a-z]Did|\bDID", path))
        require(path.startswith(("circles/src/", "circles/public/")))


def select_run(payload, workflow, sha):
    runs = payload["workflow_runs"]
    require(runs and SHA.fullmatch(sha))
    # GitHub orders this endpoint newest first. Do not fall back to older successes.
    run = runs[0]
    require(run["head_sha"] == sha and run["event"] == "push" and run["head_branch"] == "main")
    require(run["path"] == f".github/workflows/{workflow}")
    require(run["repository"]["full_name"] == REPO and run["head_repository"]["full_name"] == REPO)
    require(run["status"] == "completed" and run["conclusion"] == "success")
    require(type(run["id"]) is int and run["id"] > 0)
    require(type(run["run_attempt"]) is int and run["run_attempt"] > 0)
    return run["id"], run["run_attempt"]


def verify_job(payload, job_name, sha):
    require(payload["total_count"] == len(payload["jobs"]))
    job, = (job for job in payload["jobs"] if job["name"] == job_name)
    require(job["head_sha"] == sha and job["status"] == "completed" and job["conclusion"] == "success")


def timestamp(value):
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None)
    return parsed


def select_backup(snapshots, now):
    tags_by_run = {}
    for snapshot in snapshots:
        tags = set(snapshot.get("tags") or [])
        for tag in tags:
            if RUN_TAG.fullmatch(tag):
                tags_by_run.setdefault(tag, []).append(snapshot)
    eligible = []
    for tag, matches in tags_by_run.items():
        if len(matches) != 1:
            continue
        snapshot, = matches
        require(snapshot["hostname"] == "kamooni")
        tags = set(snapshot["tags"])
        if "kamooni-daily" not in tags or "kamooni-pending" in tags:
            continue
        if sum(bool(RUN_TAG.fullmatch(value)) for value in tags) != 1:
            continue
        start = dt.datetime.strptime(RUN_TAG.fullmatch(tag)[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
        captured = timestamp(snapshot["time"])
        if now - dt.timedelta(hours=28) <= start <= captured <= now and DIGEST.fullmatch(snapshot["id"]):
            eligible.append((start, snapshot["id"]))
    require(eligible)
    return max(eligible)[1]


def verify_rehearsal(record, fingerprint, now):
    require(DIGEST.fullmatch(fingerprint) and record["recovery_fingerprint"] == fingerprint)
    require(DIGEST.fullmatch(record["snapshot_id"]))
    require(now - dt.timedelta(days=30) <= timestamp(record["completed_at"]) <= now)
    require(re.fullmatch(r"[A-Za-z0-9_.@-]{1,80}", record["verified_by"]))
    require(type(record["restore_minutes"]) is int and record["restore_minutes"] > 0)
    require(all(record["checks"][check] is True for check in REHEARSAL_CHECKS))
    require(record["server_signing_pair"] in {"absent_preserved_original_did", "original_verified"})


def storage_layout(containers):
    require(len(containers) == 3)
    result = []
    for container, expected in zip(containers, ({"/circles", "/circles/users"}, {"/data/db"}, {"/data"})):
        mounts = [
            [mount[key] for key in ("Destination", "Type", "Source")]
            for mount in container["Mounts"] if mount["Destination"] in expected
        ]
        require({mount[0] for mount in mounts} == expected and len(mounts) == len(expected))
        require(all(mount[1] in ("volume", "bind") and mount[2] for mount in mounts))
        result.append([sorted(mounts), container["Image"] if len(result) else None])
    return result


def route_timestamp(record, mode, deployment, actor):
    require(record["mode"] == mode and record["deploymentId"] == (deployment or None))
    require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{12}Z", record["updatedAt"]))
    timestamp(record["updatedAt"])
    if actor:
        require(record["updatedBy"] == actor)
    return record["updatedAt"]


def main(command, args):
    now = dt.datetime.now(dt.timezone.utc)
    if command == "approval":
        path, candidate, serving, classification, *scope = args
        verify_approval(private_json(path), candidate, serving, classification, *scope)
    elif command == "record-routine-approval" and not args:
        record_routine_approval()
    elif command == "index-approval":
        path, candidate, serving = args
        record = private_json(path)
        print(*verify_index_approval(record, candidate, serving, now), record["release_backup_id"])
    elif command == "paths":
        paths = sys.stdin.buffer.read().decode().split("\0")
        require(paths.pop() == "")
        verify_routine_paths(paths)
    elif command == "workflow":
        print(*select_run(json.load(sys.stdin), *args))
    elif command == "job":
        verify_job(json.load(sys.stdin), *args)
    elif command == "snapshot":
        print(select_backup(json.load(sys.stdin), now))
    elif command == "rehearsal":
        path, fingerprint = args
        record = private_json(path)
        verify_rehearsal(record, fingerprint, now)
        print(record["snapshot_id"])
    elif command == "storage":
        print(json.dumps(storage_layout(json.load(sys.stdin)), sort_keys=True))
    elif command == "route":
        print(route_timestamp(json.load(sys.stdin), *args))
    elif command == "actor":
        actor = json.load(sys.stdin)["updatedBy"]
        require(0 < len(actor) <= 120 and actor.isprintable())
        print(actor)
    elif command == "watchdog":
        started_at, = args
        heartbeat = json.load(sys.stdin)["watchdogHeartbeat"]
        require(heartbeat["status"] == "current" and heartbeat["deploymentStateMatches"] is True)
        require(heartbeat["level"] in {"healthy", "warning"})
        require(timestamp(heartbeat["lastSuccessfulRunAt"]) >= timestamp(started_at))
    else:
        raise ValueError("unrecognized verification")


if __name__ == "__main__":
    try:
        main(sys.argv[1], sys.argv[2:])
    except (OSError, EOFError, ValueError, TypeError, KeyError, IndexError, AttributeError):
        sys.exit("Production release verification failed.")
