"""No live inputs. Exercise the release validator and the deployment script's real EXIT trap."""
import contextlib
import sys
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import staging_release as gate


def row(sha, image):
    return f"{sha}\t{image}\t{gate.tag(sha)}\t2026-12-20T08:00:00Z\n".encode()


OLD = "sha256:" + "b" * 64
NEW = "sha256:" + "c" * 64
RAW = row(gate.ROLLBACK, OLD)


class ReleaseTests(unittest.TestCase):
    def test_malformed_uri_does_not_reveal_credentials(self):
        import runpy
        validate = runpy.run_path(str(gate.HERE/"validate-staging-environment.py"))["validate_mongodb_uri"]
        errors = validate("mongodb://db:synthetic-secret/circles", "fixture", "fixture")
        self.assertTrue(errors)
        self.assertNotIn("synthetic-secret", str(errors))

    def test_anonymous_only_plan_never_drops_denies(self):
        from staging_policy_plan import plan
        grant = dict(Effect="Allow", Principal={"AWS":["*"]}, Action=["s3:GetObject"],
                     Resource=["arn:aws:s3:::circles/*"])
        deny = dict(grant, Effect="Deny", Condition={"StringEquals":{"aws:PrincipalType":"Anonymous"}})
        def classify(*rules):
            return plan(json.dumps(dict(Version="2012-10-17", Statement=rules)).encode())
        self.assertEqual(classify(grant), "STOP_SEPARATE_POLICY_DELETION_APPROVAL_REQUIRED")
        self.assertEqual(classify(deny), "KEEP_UNCHANGED")
        for rules in [(grant, deny), (deny, grant), (deny, grant, deny)]:
            self.assertTrue(classify(*rules).endswith("PRESERVE_ALL_DENIES"))
        for rules in [(), (grant, grant), (dict(grant, Condition={}),), (dict(grant, Principal="other"),),
                      (deny, dict(grant, Action="s3:*"))]:
            with self.assertRaises(ValueError):
                classify(*rules)
        with self.assertRaises(ValueError):
            plan(b'{"Statement":[],"Statement":[]}')

    def test_lock_inherited_only_by_deployment_children(self):
        import fcntl
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "lock"
            with path.open("w") as owner, (path.parent/"other").open("w") as other:
                fcntl.flock(owner, fcntl.LOCK_EX)
                with self.assertRaisesRegex(ValueError, "wrong lock"):
                    gate.verify_lock(other.fileno(), path)
                code = """
import sys, staging_release
path, fd = sys.argv[1:]
staging_release.verify_lock(int(fd), path)
with open(path, "a") as competing:
    try:
        staging_release.verify_lock(competing.fileno(), path)
    except BlockingIOError:
        sys.exit(0)
    sys.exit(1)
"""
                subprocess.run([sys.executable, "-B", "-c", code, str(path), str(owner.fileno())],
                               pass_fds=(owner.fileno(),), cwd=gate.HERE, check=True, timeout=10)

    def test_ledger(self):
        self.assertEqual(gate.ledger(None, True, gate.ROLLBACK), [])
        for data in [None, b"", RAW[:-1], RAW + RAW, RAW + row("a"*40, OLD),
                     RAW + row(gate.ROLLBACK[:8]+"d"*32, NEW), RAW.replace(b"12-20", b"02-31"),
                     RAW.replace(b"\t", b" "), row("a"*40, OLD)]:
            with self.assertRaises(ValueError):
                gate.ledger(data, False, gate.CANDIDATE)
        for data, image in [(RAW, OLD), (row(gate.CANDIDATE, OLD), NEW)]:
            with self.assertRaises(ValueError):
                gate.ledger(data, False, gate.CANDIDATE, image)
        with self.assertRaises(ValueError):
            gate.ledger(None, True, gate.CANDIDATE)

    def test_signed_independent_iam(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            policy = json.loads((gate.HERE / "staging-minio-policy.json").read_text())
            env = {"MINIO_ROOT_USERNAME": "synthetic"}
            inventory = dict(project=gate.PROJECT, principal=gate.digest(b"synthetic"), effectivePolicy=policy,
                             observedAt=100, images={}, volumes={}, groups=[], extraPolicies=[],
                             additionalKeys=[], isAdmin=False, anonymousGrants=[])
            proof = dict(inventory, mode="qualify", target=gate.ROLLBACK, infrastructure="a"*40,
                         ledger="absent", allowMissingLedger=True, previousImage=OLD,
                         syntheticOnly=True, offlineRecoveryVerified=True)
            audit = dict(inventory, enabled=True, inheritedGrants=[], policyCount=1)
            gate.command("openssl", "genrsa", "-out", str(root/"secret.pem"), "2048")
            gate.command("openssl", "rsa", "-in", str(root/"secret.pem"), "-pubout", "-out", str(root/"reviewer.pem"))
            protected = gate.protected

            def sign(fields=None, extra=None):
                raw = json.dumps({**audit, **(extra or {})}).encode()
                (root/"iam-inventory.json").write_bytes(raw)
                (root/"release.json").write_text(json.dumps({**proof, "inventorySha256": gate.digest(raw), **(fields or {})}))
                gate.command("openssl", "dgst", "-sha256", "-sign", str(root/"secret.pem"),
                             "-out", str(root/"release.sig"), str(root/"release.json"))
                for f in root.iterdir():
                    f.chmod(0o600)

            def check():
                gate.evidence(None, gate.ROLLBACK, "a"*40, True, env, policy, 150)

            # Only substitute temporary paths and the local test owner for the VM root key.
            with patch.object(gate, "ROOT", root), patch.object(gate, "INPUT", root), \
                 patch.object(gate, "protected", lambda p, uid=None: protected(p)):
                sign()
                check()
                (root/"release.json").write_bytes(b"{}")
                with self.assertRaises(ValueError):
                    check()
                for field in ({"groups":["admin"]}, {"additionalKeys":["other"]}, {"anonymousGrants":["*"]},
                              {"isAdmin":True}, {"effectivePolicy":{}}, {"principal":"other"}, {"target":"x"},
                              {"allowMissingLedger":False}, {"ledger":"other"}, {"observedAt":-3600}):
                    sign(field)
                    with self.assertRaises(ValueError):
                        check()
                for field in ({"inheritedGrants":["other"]}, {"enabled":False}, {"policyCount":2}):
                    sign(extra=field)
                    with self.assertRaises(ValueError):
                        check()
                sign()
                (root/"iam-inventory.json").unlink()
                with self.assertRaises(FileNotFoundError):
                    check()

    def test_runtime_volume_and_image_drift(self):
        objs, volumes, services = {}, {}, {}
        proof = {"images": {"db": OLD, "minio": OLD}, "volumes": {}}
        for name, mounts in gate.MOUNTS.items():
            obj = {"Mounts": [], "Image": OLD, "State": {"Running": True}, "Config": {"Env": []}}
            for dest, source in mounts.items():
                vol = gate.PROJECT + "_" + source
                proof["volumes"][source] = "original"
                volumes[vol] = {"CreatedAt": "original", "Driver":"local", "Options":{}, "Mountpoint":vol,
                                "Labels":{"com.docker.compose.project":gate.PROJECT, "com.docker.compose.volume":source}}
                obj["Mounts"].append(dict(Name=vol, Type="volume", Destination=dest, RW=True, Source=vol))
            objs[name] = obj
            services[name] = dict(image="local", environment={})
        objs["circles"]["Config"]["Env"] = ["KAMOONI_MEETINGS_ENABLED=false", "KAMOONI_MEETING_BRIDGE="]
        with patch.object(gate, "container", lambda name: objs[name]), patch.object(gate, "image_id", lambda ref: OLD), \
             patch.object(gate, "command", lambda *args: "circles:running" if "-a" in args
                          else "" if args[1] == "ps" or args[0] == "ss" else json.dumps([volumes[args[-1]]])):
            def check():
                gate.persistence(proof, {"services":services}, True)
            check()
            for key in ("KAMOONI_MEETINGS_ENABLED=true", "KAMOONI_MEETING_BRIDGE=stale"):
                for service in objs:
                    config = objs[service]["Config"]
                    with patch.dict(config, Env=config["Env"] + [key]), self.assertRaises(ValueError):
                        check()
            for obj in [objs["db"], objs["minio"]]:
                with patch.dict(obj, Image=NEW), self.assertRaises(ValueError):
                    check()
            for obj in objs.values():
                for mount in obj["Mounts"]:
                    with patch.dict(mount, RW=False), self.assertRaises(ValueError):
                        check()
                    with patch.dict(volumes[mount["Name"]], CreatedAt="replaced"), self.assertRaises(ValueError):
                        check()

    def test_quiet_window(self):
        for state in ("running", "paused", "restarting", "dead", "created", "unknown", ""):
            for service in ("meeting-gateway", "meeting-rtc", "cron"):
                with self.subTest(state=state, service=service), patch.object(
                        gate, "command", return_value=f"circles:running\n{service}:{state}"), self.assertRaises(ValueError):
                    gate.quiet_window()
        stopped = "circles:running\nmeeting-gateway:exited\nmeeting-rtc:exited"
        with patch.object(gate, "command", side_effect=[stopped, "0.0.0.0:443->443/tcp", ""]):
            gate.quiet_window()
        for outputs in ([""], ["invalid"], [ValueError()], [stopped, ValueError()],
                        [stopped, "", ValueError()], [stopped, "", "udp UNCONN *:7882"],
                        [stopped, "0.0.0.0:7881->7881/tcp"], [stopped, "[::]:7882->7882/udp"], [stopped, "0.0.0.0:7880-7890->7880-7890/tcp"]):
            with self.subTest(outputs=outputs), patch.object(gate, "command", side_effect=outputs), self.assertRaises(ValueError):
                gate.quiet_window()

    def test_first_qualification_then_candidate(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            ledger = root / "ledger"
            model = root / "model"
            model.write_text('{"services":{"circles":{"environment":{}}}}')
            token = root / "probe.cookie"
            token.write_text("token=fixture")
            token.chmod(0o600)
            previous = "sha256:" + "d"*64
            app = {"Image":previous, "Id":"a"*64, "Config":{"Image":"old"}}
            proof = {"controls":{}, "previousImage":previous, "observedAt":int(gate.time.time())}
            def verified(*args):
                return proof, gate.digest((root/"release.json").read_bytes())
            refs = {previous:previous, OLD:OLD, gate.tag(gate.ROLLBACK):OLD, gate.tag(gate.CANDIDATE):NEW}
            with patch.object(gate, "LEDGER", ledger), patch.object(gate, "INPUT", root), \
                 patch.object(gate, "persistence", return_value=app), patch.object(gate, "evidence", side_effect=verified), \
                 patch.object(gate, "image_id", lambda ref: refs[ref]), \
                 patch.object(gate, "command", side_effect=lambda *args, **kw:
                         ("gitSha=" + (gate.ROLLBACK if app["Image"] == OLD else gate.CANDIDATE))
                         if args[-1] == "/app/VERSION" else "Staging storage acceptance passed"):
                for mode, sha, image in [("qualify", gate.ROLLBACK, OLD), ("deploy", gate.CANDIDATE, NEW)]:
                    (root/"release.json").write_text(mode)
                    (root/"release.json").chmod(0o600)
                    if mode == "deploy":
                        with patch.dict(refs, {gate.tag(gate.ROLLBACK): NEW}), self.assertRaises(ValueError):
                            gate.gate("before", sha, mode, model)
                    pin = gate.gate("before", sha, mode, model)
                    built = gate.gate("built", sha, mode, model, image, pin=pin)
                    app.update(Image=image, Config={"Image":gate.tag(sha)})
                    accepted = gate.gate("accept", sha, mode, model, image, app["Id"], pin=built)
                    gate.gate("publish", sha, mode, model, image, app["Id"], pin=accepted)
                    proof["previousImage"] = image
                self.assertEqual([line.split("\t")[0] for line in ledger.read_text().splitlines()],
                                 [gate.ROLLBACK, gate.CANDIDATE])

    def test_window_rejection_precedes_mutation_for_both_targets(self):
        source = (gate.HERE / "deploy-staging.sh").read_text()
        start = source.index('python3 "$VALIDATOR" env-file')
        end = source.index('echo "Fetching origin/')
        preflight = source[start:end]
        armed = source.index("UNVERIFIED=true\n")
        final_check = source[source.rindex('python3 -B "$SCRIPT_DIR/staging_release.py" window', 0, armed):armed]
        # Execute both real shell boundaries. No Docker, Git or staging environment.
        harness = """
set -eu
VALIDATOR=env
ENV_FILE=fixture
SCRIPT_DIR=fixture
python3() {
    if [[ "$1" == env ]]; then [[ "$FAIL" != override ]]; return; fi
    [[ "$3" == window ]] || exit 9
    return 17
}
"""
        for sha in (gate.CANDIDATE, gate.ROLLBACK):
            for mode, part in (("override", preflight), ("busy", preflight), ("busy", final_check)):
                with self.subTest(sha=sha, mode=mode):
                    result = subprocess.run(["/bin/bash", "-c", harness + part + "echo mutation"],
                                            env={"DEPLOY_SHA":sha, "FAIL":mode, "PATH":"/usr/bin:/bin"},
                                            text=True, capture_output=True)
                    self.assertEqual(result.returncode, 1 if mode == "override" else 17, result.stderr)
                    self.assertNotIn("mutation", result.stdout)

    def test_shutdown_injection(self):
        source = (gate.HERE / "deploy-staging.sh").read_text()
        handlers = source[source.index("UNVERIFIED=false"):source.index('release_gate()')]
        run = source[source.index('UNVERIFIED=true\n'):]
        # Exercise the production mutation/acceptance code without its live SSH, Git or Docker setup.
        harness = r"""
set -euo pipefail
RENDERED_CONFIG="$PWD/model"
RENDERED_ALL_CONFIG="$PWD/all"
PREFLIGHT_PIN="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:unused"
BUILD_PIN="build-fixture"
IMAGE_LEDGER="$PWD/state/ledger"
STAGING_TARGET_APP_DIR="$PWD"
STAGING_IMAGE_TAG=fixture
PROJECT_NAME=fixture
sleep() { :; }
seq() { echo 1; }
curl() {
    if [[ "$1" == -q ]]; then
        if [[ "$FAIL" == ingress ]]; then echo 200; else echo 404; fi
        return 0
    fi
    if [[ "$FAIL" == version ]]; then echo 'mongodb://synthetic-secret'; else echo "{\"gitSha\":\"$DEPLOY_SHA\"}"; fi
}
docker() {
    case "$1" in
        exec) [[ "$FAIL" != internal ]] ;;
        inspect) if [[ "$*" == *Networks* ]]; then echo 127.0.0.1; else echo "$BUILT_IMAGE_ID"; fi ;;
        image) [[ "$FAIL" != image ]] && echo "$BUILT_IMAGE_ID" ;;
        *) return 1 ;;
    esac
}
compose() {
    echo "$*" >>trace
    case "$1" in
        stop) return 0 ;;
        ps) if [[ "$2" == -q ]]; then echo "aaaaaaaaaaaa"; fi ;;
        up) [[ "$FAIL" != start || "$*" != *force-recreate* ]] ;;
        exec)
            cat >/dev/null
            if [[ "$*" == *countDocuments* ]]; then echo 1; fi
            return 0 ;;
        *) return 1 ;;
    esac
}
release_gate() {
    read -r pin
    if [[ "$1" == accept ]]; then
        [[ "$pin" == "$BUILD_PIN" ]] || return 1
        if [[ "$FAIL" == signal ]]; then kill -TERM "$$"; fi
        [[ "$FAIL" != gate ]] || return 1
        if [[ "$FAIL" == empty ]]; then return 0; fi
        if [[ "$FAIL" == substituted ]]; then echo "unrelated"; return 0; fi
        echo "${PREFLIGHT_PIN%%:*}:${PREFLIGHT_PIN%%:*}"
        return 0
    fi
    [[ "$1" == publish && "$pin" == "$PROBE_PIN" ]] || return 1
    exec "$PYTHON" -B - <<'PYTHON'
import os, time
from unittest.mock import patch
import staging_release as gate
gate.LEDGER = gate.Path("state/ledger").resolve()
gate.INPUT = gate.LEDGER.parent
doc = gate.INPUT / "release.json"
doc.write_bytes(b"fixture")
doc.chmod(0o600)
failure = os.environ["FAIL"]
if failure == "signal-publish":
    import signal
    os.kill(os.getppid(), signal.SIGTERM)
    time.sleep(1)
targets = {"directory":"os.open", "receipt":"staging_release.durable_create", "mktemp":"tempfile.mkstemp",
           "chmod600":"os.fchmod", "rename":"os.replace", "sync":"os.fsync"}
from contextlib import nullcontext
with patch(targets[failure], side_effect=OSError("injected")) if failure in targets else nullcontext():
    gate.publish(gate.LEDGER.read_bytes(), gate.CANDIDATE, os.environ["BUILT_IMAGE_ID"],
                 gate.digest(doc.read_bytes()), {"observedAt":int(time.time())})
print("a"*64)
PYTHON
}
"""
        for case in ("start", "internal", "version", "ingress", "image", "directory", "receipt", "mktemp", "gate",
                     "empty", "chmod600", "rename", "signal", "signal-publish", "substituted", "sync", "success"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                (root/"scripts").mkdir()
                (root/"scripts/verify-chat-read-state-v2.mongo.js").write_text("fixture")
                (root/"state").mkdir(mode=0o700)
                ledger = root/"state/ledger"
                ledger.write_bytes(RAW)
                ledger.chmod(0o600)
                (root/"model").write_text('{"services":{"circles":{"environment":{"MONGODB_URI":"synthetic-secret"}}}}')
                result = subprocess.run(["/bin/bash", "-c", harness + handlers + run], cwd=root, timeout=10,
                                        env={"PATH":"/usr/bin:/bin:/opt/homebrew/bin", "FAIL":case,
                                             "PYTHON":sys.executable, "PYTHONPATH":str(gate.HERE),
                                             "BUILT_IMAGE_ID":NEW, "DEPLOY_SHA":gate.CANDIDATE},
                                        capture_output=True, text=True)
                trace = (root/"trace").read_text()
                self.assertNotIn("synthetic-secret", trace + result.stderr + result.stdout)
                self.assertIn("mongosh --nodb", trace)
                if case == "success":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(ledger.read_bytes().startswith(RAW + gate.CANDIDATE.encode()))
                    self.assertNotIn("stop nginx\n", trace)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(ledger.read_bytes(), RAW)
                    self.assertIn("stop nginx\nstop mailpit_ui_proxy\nstop circles\n", trace)
                    self.assertFalse(list(ledger.parent.glob(".verified-images.*")))


class SignedAttempt(unittest.TestCase):
    """Real signatures, isolated ledger and stubbed application / Docker observations."""

    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.model = self.root/"model"
        self.model.write_text('{"services":{"circles":{"environment":{"MINIO_ROOT_USERNAME":"fixture"}}}}')
        self.ledger = self.root/"verified-images.tsv"
        self.ledger.write_bytes(RAW)
        self.now = 1000
        self.runtime = False
        self.probes = []
        self.during_probe = lambda: None
        self.original_command = gate.command
        self.original_protected = gate.protected
        self.original_command("openssl", "genrsa", "-out", str(self.root/"secret.pem"), "2048")
        self.original_command("openssl", "rsa", "-in", str(self.root/"secret.pem"), "-pubout",
                              "-out", str(self.root/"reviewer.pem"))
        (self.root/"probe.cookie").write_text("token=fixture")
        for name, value in {
                "LEDGER": self.ledger, "ROOT": self.root, "INPUT": self.root, "command": self.command,
                "protected": lambda p, uid=None: self.original_protected(p),
                "image_id": lambda ref: NEW if ref == gate.tag(gate.CANDIDATE) else OLD,
                "persistence": self.running}.items():
            self.stack.enter_context(patch.object(gate, name, value))
        self.stack.enter_context(patch.object(gate.time, "time", lambda: self.now))
        self.sign("A")

    def sign(self, name):
        inventory = dict(project=gate.PROJECT, principal=gate.digest(b"fixture"), observedAt=1000,
                         effectivePolicy=json.loads((gate.HERE/"staging-minio-policy.json").read_text()),
                         images={}, volumes={}, groups=[], extraPolicies=[], additionalKeys=[], isAdmin=False,
                         anonymousGrants=[], enabled=True, inheritedGrants=[], policyCount=1)
        data = json.dumps(inventory).encode()
        proof = dict(inventory, inventorySha256=gate.digest(data), mode="deploy", target=gate.CANDIDATE,
                     infrastructure="f"*40, ledger=gate.digest(RAW), allowMissingLedger=False, previousImage=OLD,
                     syntheticOnly=True, offlineRecoveryVerified=True, controls={"case":name})
        (self.root/"iam-inventory.json").write_bytes(data)
        (self.root/"release.json").write_text(json.dumps(proof))
        self.original_command("openssl", "dgst", "-sha256", "-sign", str(self.root/"secret.pem"),
                              "-out", str(self.root/"release.sig"), str(self.root/"release.json"))
        for f in self.root.iterdir():
            if f.is_file():
                f.chmod(0o600)
        return gate.digest((self.root/"release.json").read_bytes())

    def running(self, proof, model, runtime):
        self.assertEqual(runtime, self.runtime)
        return {"Image":NEW if runtime else OLD, "Id":"a"*64,
                "Config":{"Image":gate.tag(gate.CANDIDATE if runtime else gate.ROLLBACK)}}

    def command(self, *args, data=None):
        if args[0] == "openssl":
            return self.original_command(*args, data=data)
        if args[0] == "git":
            return "f"*40
        if args[-1] == "/app/VERSION":
            return "gitSha=" + (gate.CANDIDATE if self.runtime else gate.ROLLBACK)
        if data and "cookie" in json.loads(data):
            self.probes.append(json.loads(data)["case"])
            self.during_probe()
            return "Staging storage acceptance passed"
        return ""

    def before(self):
        pin = gate.gate("before", gate.CANDIDATE, "deploy", self.model)
        self.assertEqual(pin.split(":")[0], gate.digest((self.root/"release.json").read_bytes()))
        return pin

    def built(self, pin):
        return gate.gate("built", gate.CANDIDATE, "deploy", self.model, NEW, pin=pin)

    def probe(self, pin):
        self.runtime = True
        return gate.gate("accept", gate.CANDIDATE, "deploy", self.model, NEW, "a"*64, pin=pin)

    def publish(self, pin):
        return gate.gate("publish", gate.CANDIDATE, "deploy", self.model, NEW, "a"*64, pin=pin)

    def accept(self, pin):
        return self.publish(self.probe(pin))

    def test_substitution_between_probe_and_publication(self):
        accepted = self.probe(self.built(self.before()))
        self.sign("B")
        with self.assertRaisesRegex(ValueError, "substituted"):
            self.publish(accepted)
        self.sign("A")
        with self.assertRaises(FileExistsError):
            self.publish(accepted)
        self.assertEqual(self.ledger.read_bytes(), RAW)

    def test_valid_signed_replacement_before_build(self):
        pin = self.before()
        self.sign("B")
        with self.assertRaisesRegex(ValueError, "substituted"):
            self.built(pin)
        self.sign("A")
        with self.assertRaises(FileExistsError):
            self.built(pin)
        self.assertEqual(self.ledger.read_bytes(), RAW)

    def test_valid_signed_replacement_before_acceptance(self):
        pin = self.built(self.before())
        self.sign("B")
        with self.assertRaisesRegex(ValueError, "substituted"):
            self.accept(pin)
        self.assertEqual(self.probes, [])
        self.assertEqual(self.ledger.read_bytes(), RAW)

    def test_valid_signed_replacement_during_probes(self):
        pin = self.built(self.before())
        self.during_probe = lambda: self.sign("B")
        with self.assertRaisesRegex(ValueError, "release changed"):
            self.accept(pin)
        self.assertEqual(self.probes, ["A"])
        self.assertEqual(self.ledger.read_bytes(), RAW)

    def test_valid_signed_replacement_immediately_before_publication(self):
        pin = self.built(self.before())
        original = gate.durable_create
        def switch(path, value):
            original(path, value)
            if path.suffix == ".release":
                self.sign("B")
        with patch.object(gate, "durable_create", switch), self.assertRaisesRegex(ValueError, "release changed"):
            self.accept(pin)
        self.assertEqual(self.probes, ["A"])
        self.assertEqual(self.ledger.read_bytes(), RAW)
        self.assertFalse(list(self.root.glob(".verified-images.*")))

    def test_expiry_during_probe(self):
        pin = self.built(self.before())
        self.during_probe = lambda: setattr(self, "now", 4601)
        with self.assertRaisesRegex(ValueError, "expired"):
            self.probe(pin)
        self.assertEqual(self.ledger.read_bytes(), RAW)
        self.assertEqual(self.probes, ["A"])

    def test_continuations_cannot_change_image_or_container(self):
        build = self.built(self.before())
        with self.assertRaisesRegex(ValueError, "wrong attempt"):
            gate.gate("accept", gate.CANDIDATE, "deploy", self.model, OLD, "a"*64, pin=build)
        probe = self.probe(build)
        with self.assertRaisesRegex(ValueError, "wrong attempt"):
            gate.gate("publish", gate.CANDIDATE, "deploy", self.model, NEW, "b"*64, pin=probe)
        self.assertEqual(self.ledger.read_bytes(), RAW)

    def test_expiry_at_publication(self):
        pin = self.built(self.before())
        original = gate.durable_create
        def expire(path, value):
            original(path, value)
            if path.suffix == ".release":
                self.now += 3601
        with patch.object(gate, "durable_create", expire), self.assertRaisesRegex(ValueError, "expired"):
            self.accept(pin)
        self.assertEqual(self.ledger.read_bytes(), RAW)

    def test_receipt_and_replay_after_success(self):
        pin = self.built(self.before())
        identity = self.accept(pin)
        data = self.ledger.read_bytes()
        self.assertTrue(data.startswith(RAW))
        self.assertEqual(len(data.splitlines()), 2)
        self.assertEqual(data.splitlines()[1].split(b"\t")[:3],
                         [gate.CANDIDATE.encode(), NEW.encode(), gate.tag(gate.CANDIDATE).encode()])
        receipt = self.root/("verified-" + gate.digest(data) + ".release")
        self.assertEqual(gate.protected(receipt).decode().strip(), identity)
        self.assertEqual(identity, gate.digest((self.root/"release.json").read_bytes()))
        with self.assertRaises(FileExistsError):
            self.accept(pin)
        self.runtime = False
        with self.assertRaises(ValueError):
            self.before()
        self.ledger.write_bytes(RAW)  # Simulate recovery of the prior ledger alone.
        with self.assertRaises(FileExistsError):
            self.before()
        self.assertEqual(self.probes, ["A"])

    def test_unfinished_attempt_requires_new_signed_bytes(self):
        pin = self.before()  # Simulate process loss during the build.
        with self.assertRaises(FileExistsError):
            self.before()
        with self.assertRaises(ValueError):
            self.built(pin.split(":")[0] + ":" + "0"*64)
        self.sign("B")
        candidate = self.built(self.before())
        with self.assertRaises(FileNotFoundError):
            self.accept(pin)
        self.accept(candidate)
        self.assertEqual(self.probes, ["B"])

    def test_failed_probes_cannot_retry_with_same_document(self):
        pin = self.built(self.before())
        def fail():
            raise RuntimeError("probe failed")
        self.during_probe = fail
        with self.assertRaises(RuntimeError):
            self.accept(pin)
        self.during_probe = lambda: None
        with self.assertRaises(FileExistsError):
            self.accept(pin)
        self.runtime = False
        with self.assertRaises(FileExistsError):
            self.before()
        self.assertEqual(self.ledger.read_bytes(), RAW)
        self.sign("B")
        self.accept(self.built(self.before()))
        self.assertEqual(self.probes, ["A", "B"])

    def test_concurrent_preflight_and_acceptance(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        def race(task):
            barrier = Barrier(2)
            def run():
                barrier.wait(timeout=5)
                try:
                    return task()
                except FileExistsError:
                    return None
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = [pool.submit(run) for _ in range(2)]
                winners = [f.result() for f in results if f.result() is not None]
            self.assertEqual(len(winners), 1)
            return winners[0]
        preflight = race(self.before)
        build = race(lambda: self.built(preflight))
        accepted = race(lambda: self.probe(build))
        self.assertEqual(race(lambda: self.publish(accepted)), preflight.split(":")[0])
        self.assertEqual(self.probes, ["A"])
        self.assertEqual(len(self.ledger.read_bytes().splitlines()), 2)


if __name__ == "__main__":
    unittest.main()
