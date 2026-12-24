"""Hosted verification tooling. Never imports environment files or deploys."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


KNOWN_MONGO = {"GHSA-qmhq-mh7j-xr7c", "GHSA-77w5-j825-v4qm", "GHSA-c5cf-gf4q-92vj"}
MINIO_INDEX = "14cea493d9a34af32f524e538b8346cf79f3321eff8e708c1e2960462bd8936e"
MINIO_AMD64 = "a1a8bd4ac40ad7881a245bab97323e18f971e4d4cba2c2007ec1bedd21cbaba2"
MINIO_CONFIG = "69b2ec208575b69597784255eec6fa6a2985ee9e1a47f4411a51f7f5fdd193a9"
DOCKER = ["docker", "--context", "default"]


def advisories(directory):
    result = subprocess.run(["bun", "audit", "--json"], cwd=directory, capture_output=True, check=False)
    report = json.loads(result.stdout)
    if (not isinstance(report, dict) or result.returncode not in (0, 1)
            or (result.returncode == 1 and not report)):
        raise RuntimeError("Bun did not return a valid advisory report")
    findings = set()
    for package, entries in report.items():
        if not re.fullmatch(r"[@a-zA-Z0-9._/-]+", package) or not isinstance(entries, list):
            raise RuntimeError("Unexpected npm advisory response")
        for entry in entries:
            ghsa = re.fullmatch(r"https://github.com/advisories/(GHSA-[a-z0-9-]+)", entry["url"])
            severity = entry["severity"]
            affected = entry["vulnerable_versions"]
            if (not ghsa or severity not in {"info", "low", "moderate", "high", "critical"}
                    or not re.fullmatch(r"[A-Za-z0-9<>=~^*| .+_-]+", affected)):
                raise RuntimeError("Unexpected npm advisory record")
            findings.add((package, ghsa[1], severity, affected))
    return findings


def baseline(checkout, module, revision, directory):
    for name in ("package.json", "bun.lock"):
        committed = subprocess.check_output(["git", "-C", checkout, "show", f"{revision}:{module}/{name}"])
        (directory / name).write_bytes(committed)
    return advisories(directory)


def audit():
    revision = os.environ["DECEMBER_SHA"]
    new_findings = False
    with tempfile.TemporaryDirectory() as scratch:
        scratch = Path(scratch)
        for label, checkout, compare, modules in (
            ("infrastructure", Path(os.environ["RUNNER_TEMP"]) / "frozen-infra",
             os.environ["INFRA_SHA"] + "^", ("circles",)),
            ("combined", Path("combined"), revision, ("circles", "circles/registration-ops")),
            ("rollback", Path("rollback"), revision, ("circles", "circles/registration-ops")),
        ):
            for module in modules:
                old = baseline(checkout, module, compare, scratch)
                current = advisories(checkout / module)
                print(f"{label} {module} — {len(current)} findings")
                for item in sorted(current):
                    package, advisory, severity, affected = item
                    if item not in old:
                        status = "new relative to baseline"
                        new_findings = True
                    elif package == "mongodb" and advisory in KNOWN_MONGO:
                        status = "existing MongoDB advisory"
                    else:
                        status = "existing in baseline"
                    print(f"  {status} | {package} | {advisory} | {severity} | {affected}")
    if new_findings:
        raise SystemExit("New or changed advisories require review")


def minio_reference(value, digests):
    match = re.fullmatch(r"([a-z0-9.-]+/[a-z0-9]+(?:[._/-][a-z0-9]+)*)@sha256:([0-9a-f]{64})", value)
    if not match or match[2] not in digests:
        raise SystemExit("Configure a public KAMOONI_CI_MINIO_IMAGE at the reviewed index or amd64 manifest digest.")
    return match[1], match[2]


def registry_manifest(reference, digest):
    raw = subprocess.check_output(DOCKER + ["buildx", "imagetools", "inspect", "--raw", reference], timeout=60)
    if hashlib.sha256(raw).hexdigest() != digest:
        raise SystemExit("Registry manifest differs from the reviewed digest")
    return json.loads(raw)


def verify_local_minio(reference):
    platform = subprocess.check_output(DOCKER + ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}",
                                                  reference], text=True, timeout=30).strip()
    if platform != "linux/amd64":
        raise SystemExit("Cached MinIO image is not linux/amd64")


def prepare_minio():
    reference = os.environ.get("CI_MINIO_IMAGE", "")
    repository, digest = minio_reference(reference, {MINIO_INDEX, MINIO_AMD64})
    if digest == MINIO_INDEX:
        index = registry_manifest(reference, MINIO_INDEX)
        amd64 = [m["digest"] for m in index["manifests"]
                 if m.get("platform", {}).get("os") == "linux"
                 and m["platform"].get("architecture") == "amd64"]
        if amd64 != ["sha256:" + MINIO_AMD64]:
            raise SystemExit("Registry index does not resolve to the reviewed amd64 manifest")

    platform_ref = f"{repository}@sha256:{MINIO_AMD64}"
    manifest = registry_manifest(platform_ref, MINIO_AMD64)
    if manifest["config"]["digest"] != "sha256:" + MINIO_CONFIG:
        raise SystemExit("Registry manifest does not identify the reviewed image configuration")

    # Pull the immutable child. Docker verifies the content-addressed blobs.
    subprocess.run(DOCKER + ["pull", "--platform", "linux/amd64", platform_ref],
                   stdout=sys.stderr, check=True, timeout=180)
    verify_local_minio(platform_ref)
    print(platform_ref)


def replace_once(source, before, after):
    if source.count(before) != 1:
        raise RuntimeError("Frozen harness no longer matches the Linux relay adapter")
    return source.replace(before, after)


def linux_relay(source):
    # The test's Docker network already exists when exercise_ingress runs.
    # Bind Next to that bridge's IPv4 gateway and nowhere else. Keep MinIO,
    # MongoDB and published NGINX ports on the original loopback fixtures.
    source = replace_once(source, '    with socket.socket() as sock:', '''    gateway = run(DOCKER + ["network", "inspect", RUN, "--format",
                             "{{(index .IPAM.Config 0).Gateway}}"])
    gateway = str(ipaddress.IPv4Address(gateway))
    if not ipaddress.IPv4Address(gateway).is_private or gateway.startswith("127."):
        raise RuntimeError("Expected a private Docker bridge gateway")
    with socket.socket() as sock:''')
    source = replace_once(source, 'import http.client\n', 'import http.client\nimport ipaddress\n')
    source = replace_once(source, 'sock.bind(("127.0.0.1", 0))', 'sock.bind((gateway, 0))')
    source = replace_once(source, '"-H", "127.0.0.1", "-p", str(port)', '"-H", gateway, "-p", str(port)')
    source = replace_once(source, 'socket.create_connection(("127.0.0.1", port)', 'socket.create_connection((gateway, port)')
    return replace_once(source, 'http://host.docker.internal:{port}', 'http://{gateway}:{port}')


def rehearse():
    reference = os.environ.get("CI_MINIO_PLATFORM_REF", "")
    minio_reference(reference, {MINIO_AMD64})
    verify_local_minio(reference)
    frozen = Path(os.environ["RUNNER_TEMP"]) / "frozen-infra" / "circles"
    with tempfile.TemporaryDirectory() as scratch:
        adapter = Path(scratch) / "circles"
        for folder in ("scripts", "nginx"):
            shutil.copytree(frozen / folder, adapter / folder)
        harness = adapter / "scripts/test-staging-minio.py"
        source = replace_once(harness.read_text(), f'MINIO = "sha256:{MINIO_INDEX}"',
                              f"MINIO = {reference!r}")
        harness.write_text(linux_relay(source))
        subprocess.run([sys.executable, "-B", str(harness), str(Path("combined/circles").resolve())],
                       env={"PATH": os.environ["PATH"], "HOME": os.environ["HOME"],
                            "TEST_DOCKER_CONTEXT": "default"}, check=True)


if __name__ == "__main__":
    commands = {"audit": audit, "prepare-minio": prepare_minio, "rehearse": rehearse}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        raise SystemExit("Expected audit, prepare-minio or rehearse")
    commands[sys.argv[1]]()
