import datetime as dt
import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import common
import launch
import worker


def plan_fixture():
    return {
        "snapshot_id": "1" * 64, "recovery_fingerprint": "2" * 64,
        "receiver_fingerprint": ":".join(["AB"] * 32), "recovery_hostname": "kamooni-recovery-synthetic",
        "receiver_dir": "/run/kamooni-recovery-synthetic", "app_sha": "3" * 40,
        "mongo_digest": "mongo@sha256:" + "4" * 64, "minio_digest": "minio/minio@sha256:" + "5" * 64,
        "images_sha256": "6" * 64, "deployment_id": "synthetic-deployment", "verified_by": "synthetic",
        "production_ssh": "source.example.invalid", "recovery_ssh": "target.example.invalid",
        "cloud": "synthetic", "project_id": "7" * 32,
        "server_id": "88888888-8888-8888-8888-888888888888",
        "volume_ids": ["99999999-9999-9999-9999-999999999999"],
        "port_ids": ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"],
        "account_email": "synthetic@example.invalid", "account_did": "b" * 64,
        "chat_id": "c" * 24, "message_id": "d" * 24, "attachment_path": "/private-media/" + "e" * 24,
        "image_ids": {name: "sha256:" + digit * 64 for name, digit in zip(
            ("mongo", "minio", "app", "browser"), "abcd"
        )},
        "historical_missing_dids_sha256": None,
    }


class RecoveryTests(unittest.TestCase):
    def test_plan_has_closed_schema(self):
        plan = plan_fixture()
        self.assertEqual(common.validate_plan(plan), plan)
        for change in (
            {"snapshot_id": "-invalid"}, {"receiver_fingerprint": "AA"}, {"recovery_hostname": "kamooniorg"},
            {"receiver_dir": "/root"}, {"attachment_path": "https://external.invalid/a"},
            {"production_ssh": plan["recovery_ssh"]}, {"secret": "synthetic"}, {"volume_ids": []},
        ):
            with self.subTest(change=change), self.assertRaises(common.Stop):
                common.validate_plan(plan | change)

    def test_retained_hash_prevents_unreviewed_execution(self):
        with self.assertRaises(common.Stop):
            common.reviewed_script("verify.sh", b"unexpected input")

    def test_retained_main_is_never_loaded_by_worker(self):
        script = "#!/bin/bash\nexec python3 - <<'PY'\n" + '''
raise RuntimeError("unreviewed top-level entrypoint")
def check_dids():
    return "defined"
''' + "PY\n"
        functions = common.verifier_functions(script, {})
        self.assertEqual(functions["check_dids"](), "defined")

    def test_signing_receipt_uses_only_the_disposition_verified_by_the_did_check(self):
        script = "#!/bin/bash\nexec python3 - <<'PY'\n" + '''
def check_dids(evidence, missing):
    manifest = evidence["manifest"]
    if manifest == "server_did_signing_pair=present" and not evidence["matching_pair"]:
        raise ValueError("signing keys do not match")
''' + "PY\n"
        check = common.verifier_functions(script, {})["check_dids"]
        present = "server_did_signing_pair=present"
        evidence = {"manifest": present, "matching_pair": True}
        verified = check(evidence, set())
        evidence["manifest"] = "unverified value after the check"
        self.assertEqual(worker.signing_pair_receipt_value(verified), "original_verified")
        absent = check({"manifest": "server_did_signing_pair=absent", "matching_pair": False}, set())
        self.assertEqual(worker.signing_pair_receipt_value(absent),
                         "absent_preserved_original_did")
        with self.assertRaises(ValueError):
            check({"manifest": present, "matching_pair": False}, set())
        for malformed in ("", None, "unknown", "server_did_signing_pair=absent\n" + present):
            with self.subTest(malformed=malformed), self.assertRaises(common.Stop):
                worker.signing_pair_receipt_value(check({"manifest": malformed, "matching_pair": False}, set()))

    def test_fingerprint_and_eligible_snapshot_must_match(self):
        plan = plan_fixture()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "probe.json"
            record = {key: plan[key] for key in ("snapshot_id", "recovery_fingerprint")}
            record.update(serving_sha="f" * 40, observed_at=dt.datetime.now(dt.timezone.utc).isoformat())
            path.write_text(json.dumps(record))
            path.chmod(0o600)
            launch.verify_probe(plan, path)
            for key in ("snapshot_id", "recovery_fingerprint"):
                with self.subTest(key=key), self.assertRaises(common.Stop):
                    launch.verify_probe(plan | {key: "0" * 64}, path)

    def test_post_cutover_allows_snapshot_rotation_only_with_same_fingerprint(self):
        plan = plan_fixture()
        with tempfile.TemporaryDirectory() as directory:
            before = Path(directory) / "before"
            after = Path(directory) / "after"
            record = {key: plan[key] for key in ("snapshot_id", "recovery_fingerprint")}
            record.update(serving_sha="a" * 40, observed_at=dt.datetime.now(dt.timezone.utc).isoformat())
            before.write_text(json.dumps(record))
            before.chmod(0o600)
            record.update(serving_sha="b" * 40, snapshot_id="c" * 64)
            after.write_text(json.dumps(record))
            after.chmod(0o600)
            launch.compare_probes(plan, before, after, "b" * 40)
            record["recovery_fingerprint"] = "d" * 64
            after.write_text(json.dumps(record))
            with self.assertRaises(common.Stop):
                launch.compare_probes(plan, before, after, "b" * 40)

    def test_receipt_check_names_match_existing_ops01_verifier(self):
        verify = runpy.run_path(str(Path(__file__).resolve().parent.parent / "verify-production-release.py"))
        self.assertEqual(set(common.CHECKS), verify["REHEARSAL_CHECKS"])
        plan = plan_fixture()
        now = dt.datetime.now(dt.timezone.utc)
        receipt = {
            "snapshot_id": plan["snapshot_id"], "recovery_fingerprint": plan["recovery_fingerprint"],
            "completed_at": now.isoformat(), "verified_by": plan["verified_by"], "restore_minutes": 15,
            "server_signing_pair": "absent_preserved_original_did", "checks": dict.fromkeys(common.CHECKS, True),
        }
        verify["verify_rehearsal"](receipt, plan["recovery_fingerprint"], now)

    def test_no_production_integration_keys_or_hosts_in_runtime_environment(self):
        settings = {
            "mongo_login": {"username": "synthetic", "password": "synthetic", "authDb": "admin"},
            "MINIO_ROOT_USERNAME": "synthetic", "MINIO_ROOT_PASSWORD": "synthetic",
            "POSTMARK_API_TOKEN": "should-not-cross", "STRIPE_SECRET_KEY": "should-not-cross",
            "TELEGRAM_BOT_TOKEN": "should-not-cross", "OPENAI_API_KEY": "should-not-cross",
        }
        env = worker.app_environment(settings, "ephemeral")
        self.assertNotIn("should-not-cross", env.values())
        self.assertEqual(env["CRON_SECRET"], "")
        self.assertEqual(env["VDB_ENABLED"], "false")
        self.assertIn("@127.0.0.1:", env["MONGODB_URI"])
        self.assertEqual(env["APP_DIR"], "/circles")

    def test_namespace_rejects_shared_host_and_external_routes(self):
        def result(value):
            return subprocess.CompletedProcess([], 0, stdout=json.dumps(value).encode())

        loopback = [{"ifname": "lo", "addr_info": [{"local": "127.0.0.1"}, {"local": "::1"}]}]
        with patch.object(os, "readlink", side_effect=["same", "same"]):
            with self.assertRaises(common.Stop):
                worker.verify_namespace(37)
        with patch.object(os, "readlink", side_effect=["private", "host"]), patch.object(
            worker, "command", side_effect=[result(loopback + [{"ifname": "eth0"}])]
        ), self.assertRaises(common.Stop):
            worker.verify_namespace(37)
        with patch.object(os, "readlink", side_effect=["private", "host"]), patch.object(
            worker, "command", side_effect=[result(loopback), result([{"dst": "default", "dev": "lo"}])]
        ), self.assertRaises(common.Stop):
            worker.verify_namespace(37)
        with patch.object(os, "readlink", side_effect=["private", "host"]), patch.object(
            worker, "command", side_effect=[result(loopback), result([]), result([])]
        ):
            self.assertEqual(worker.verify_namespace(37), "private")

    def test_bind_mounts_must_keep_both_identity_volumes_read_only(self):
        base = Path("/isolated")
        mounts = [
            {"Type": "bind", "Destination": "/circles", "Source": str(base / "app-data"), "RW": False},
            {"Type": "bind", "Destination": "/circles/users", "Source": str(base / "user-data"), "RW": False},
        ]
        worker.verify_app_mounts({"Mounts": mounts}, base)
        mounts[1]["RW"] = True
        with self.assertRaises(common.Stop):
            worker.verify_app_mounts({"Mounts": mounts}, base)

    def test_app_cannot_start_if_namespace_is_unverified_at_either_prestart_gate(self):
        prefix = ("docker",)
        work = Path("/synthetic")
        for observations, expected_commands in (
            ([common.Stop("external route")], []),
            (["private", "changed"], ["create"]),
            (["private", "private"], ["create", "start"]),
        ):
            with self.subTest(expected_commands=expected_commands), patch.object(
                worker, "verify_namespace", side_effect=observations
            ), patch.object(worker, "command") as docker, patch.object(worker, "inspect"), patch.object(
                worker, "verify_container"
            ), patch.object(worker, "verify_app_mounts"):
                arguments = (prefix, "synthetic-image", [], 37, "private", "container:anchor", work,
                             lambda *_: "synthetic-mount", {})
                if "start" in expected_commands:
                    worker.start_application(*arguments)
                else:
                    with self.assertRaises(common.Stop):
                        worker.start_application(*arguments)
                self.assertEqual([call.args[0][1] for call in docker.call_args_list], expected_commands)

    def test_history_is_never_implicitly_accepted(self):
        evidence = {"dids": [{"did": "a" * 64}]}
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(common.Stop):
                worker.check_historical_gaps(plan_fixture(), evidence, Path(directory))
            reviewed = common.hashlib.sha256(("a" * 64 + "\n").encode()).hexdigest()
            self.assertEqual(worker.check_historical_gaps(
                plan_fixture() | {"historical_missing_dids_sha256": reviewed}, evidence, Path(directory)
            ), {"a" * 64})

    def test_teardown_stops_if_scope_verification_fails(self):
        with patch.object(launch, "check_cloud", side_effect=common.Stop("wrong project")), patch.object(
            launch, "cloud_command"
        ) as destroy, self.assertRaises(common.Stop):
            launch.teardown(plan_fixture())
        destroy.assert_not_called()

    def test_teardown_only_deletes_approved_server_and_surviving_volume(self):
        plan = plan_fixture()
        volume, = plan["volume_ids"]
        with patch.object(launch, "check_cloud", side_effect=[
            (True, {volume}, set(plan["port_ids"])), (False, {volume}, set()),
        ]), patch.object(launch, "cloud_command") as destroy, patch.object(launch, "wait_absent") as wait:
            launch.teardown(plan)
        self.assertEqual([call.args[1:] for call in destroy.call_args_list],
                         [("server", "delete", plan["server_id"]), ("volume", "delete", volume)])
        self.assertEqual([call.args[1:] for call in wait.call_args_list],
                         [("server", {plan["server_id"]}), ("port", set(plan["port_ids"])), ("volume", {volume})])

    def test_receipt_is_private_and_cannot_be_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipt.json"
            launch.write_receipt(path, {"checks": dict.fromkeys(common.CHECKS, True)})
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            with self.assertRaises(FileExistsError):
                launch.write_receipt(path, {})

    def test_run_writes_receipt_only_after_functional_success_and_teardown(self):
        completed = dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=1)
        output = b"OPS01_RESULT " + json.dumps({
            "completed_at": completed.isoformat(), "server_signing_pair": "absent_preserved_original_did",
        }).encode()
        for worker_result, teardown_result, expect_receipt in (
            (common.Stop("functional checks failed"), None, False),
            (b"OPS01_FAILURE isolated application and browser", None, False),
            (output, common.Stop("cleanup incomplete"), False),
            (output, None, True),
        ):
            with (
                self.subTest(expect_receipt=expect_receipt, teardown_result=teardown_result),
                tempfile.TemporaryDirectory() as directory,
                patch.object(launch.sys.stdin, "isatty", return_value=True),
                patch.object(launch.sys.stderr, "isatty", return_value=True),
                patch("builtins.input", return_value=launch.CONFIRMATION),
                patch.object(launch, "verify_probe"),
                patch.object(launch, "check_cloud"),
                patch.object(launch, "verify_guest"),
                patch.object(launch.getpass, "getpass", return_value="synthetic"),
                patch.object(launch.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)),
                patch.object(launch, "remote_python", side_effect=[None, worker_result]),
                patch.object(launch, "teardown", side_effect=teardown_result) as teardown,
            ):
                receipt = Path(directory) / "receipt.json"
                args = SimpleNamespace(receipt=receipt, probe=Path("synthetic-probe"))
                arguments = (args, plan_fixture(), Path("synthetic-ssh"), "verifier", "transfer", "unseal")
                if expect_receipt:
                    launch.run(*arguments)
                else:
                    with self.assertRaises((common.Stop, ValueError)):
                        launch.run(*arguments)
                teardown.assert_called_once()
                self.assertEqual(receipt.exists(), expect_receipt)

    @unittest.skipUnless(os.environ.get("OPS01_LOCAL_RETAINED"), "requires operator's local reviewed copies")
    def test_real_retained_adapters_locally_without_running_ssh(self):
        retained = Path(os.environ["OPS01_LOCAL_RETAINED"])
        scripts = {name: common.reviewed_script(name, (retained / name).read_bytes())
                   for name in common.SCRIPT_HASHES}
        plan = plan_fixture()
        transfer = common.render_transfer(scripts["transfer.sh"], plan, Path("/private/test ssh config"))
        subprocess.run(["bash", "-n"], input=transfer, text=True, check=True)
        self.assertIn(plan["production_ssh"], transfer)
        self.assertIn(plan["recovery_hostname"], transfer)
        self.assertNotIn("kamooni-recovery-20261127", transfer)
        self.assertIn(plan["app_sha"], common.render_unseal(scripts["unseal.sh"], plan))
        common.verifier_functions(scripts["verify.sh"], {})


if __name__ == "__main__":
    unittest.main()
