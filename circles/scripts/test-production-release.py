import datetime as dt
import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location("verify_release", Path(__file__).with_name("verify-production-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
NOW = dt.datetime(2026, 11, 30, 10, tzinfo=dt.timezone.utc)
CANDIDATE, SERVING = "a" * 40, "b" * 40


class ReleaseTests(unittest.TestCase):
    def test_approval_binds_both_shas_and_classification(self):
        record = dict(candidate_sha=CANDIDATE, serving_sha=SERVING, classification="routine",
                      approved_by="release-operator", production_approved=True)
        release.verify_approval(record, CANDIDATE, SERVING, "routine")
        for wrong in (dict(classification="sensitive"), dict(classification="high-risk"),
                      dict(classification=None), dict(production_approved=False),
                      dict(serving_sha="c" * 40), dict(candidate_sha="c" * 40)):
            with self.subTest(wrong=wrong), self.assertRaises(ValueError):
                release.verify_approval(record | wrong, CANDIDATE, SERVING, "routine")

    def test_protected_paths_require_supervised_release(self):
        release.verify_routine_paths(["circles/src/components/layout/home.tsx"])
        for path in ("circles/src/lib/auth/registration-routing.ts", "circles/docker-compose.yml",
                     "circles/src/lib/data/db.ts", "circles/scripts/test.sh", "circles/bun.lock"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                release.verify_routine_paths(["circles/src/components/layout/home.tsx", path])

    def test_only_latest_trusted_main_push_and_required_job_count(self):
        run = dict(head_sha=CANDIDATE, event="push", head_branch="main", path=".github/workflows/build-check.yml",
                   repository={"full_name": release.REPO}, head_repository={"full_name": release.REPO},
                   status="completed", conclusion="success", id=17, run_attempt=2)
        self.assertEqual(release.select_run({"workflow_runs": [run]}, "build-check.yml", CANDIDATE), (17, 2))
        for wrong in (dict(event="pull_request"), dict(head_sha=SERVING),
                      dict(conclusion="failure"), dict(head_repository={"full_name": "other/circles"}),
                      dict(path=".github/workflows/lookalike.yml")):
            with self.subTest(wrong=wrong), self.assertRaises(ValueError):
                release.select_run({"workflow_runs": [run | wrong, run]}, "build-check.yml", CANDIDATE)
        job = dict(name="build", status="completed", conclusion="success", head_sha=CANDIDATE)
        release.verify_job(dict(total_count=1, jobs=[job]), "build", CANDIDATE)
        with self.assertRaises(ValueError):
            release.verify_job(dict(total_count=1, jobs=[job | dict(conclusion="skipped")]), "build", CANDIDATE)

    def test_eligible_complete_backup_is_required_within_28_hours(self):
        def snapshot(hours, suffix="a", flags=("kamooni-daily",)):
            start = NOW - dt.timedelta(hours=hours)
            tag = f"kamooni-{start.strftime('%Y%m%dT%H%M%SZ')}.AAAAAAAA"
            return dict(id=suffix * 64, hostname="kamooni", tags=[tag, *flags],
                        time=(start + dt.timedelta(minutes=1)).isoformat())

        fresh = snapshot(28)
        self.assertEqual(release.select_backup([fresh], NOW), fresh["id"])
        for snapshots in ([snapshot(29)], [snapshot(-1)], [snapshot(1, flags=("kamooni-pending",))],
                          [fresh, snapshot(28, "b", ("kamooni-pending",))]):
            with self.subTest(snapshots=snapshots), self.assertRaises(ValueError):
                release.select_backup(snapshots, NOW)

    def test_rehearsal_expiry_scope_and_material_fingerprint(self):
        record = dict(recovery_fingerprint="a" * 64, snapshot_id="b" * 64,
                      completed_at=(NOW - dt.timedelta(days=30)).isoformat(), restore_minutes=22,
                      verified_by="release-operator", server_signing_pair="absent_preserved_original_did",
                      checks=dict.fromkeys(release.REHEARSAL_CHECKS, True))
        release.verify_rehearsal(record, "a" * 64, NOW)
        with self.assertRaises(ValueError):
            release.verify_rehearsal(record, "c" * 64, NOW)
        with self.assertRaises(ValueError):
            release.verify_rehearsal(record, "a" * 64, NOW + dt.timedelta(seconds=1))
        for key in release.REHEARSAL_CHECKS:
            with self.subTest(key=key), self.assertRaises(ValueError):
                release.verify_rehearsal(record | dict(checks=record["checks"] | {key: False}), "a" * 64, NOW)

    def test_route_observation_requires_exact_owner_and_deployment(self):
        observed = dict(mode="pending", deploymentId="deployed", updatedBy="ops01:resumed",
                        updatedAt="2026-11-30T09:56:59.000Z")
        self.assertEqual(release.route_timestamp(observed, "pending", "deployed", "ops01:resumed"),
                         observed["updatedAt"])
        for patch in (dict(updatedBy="watchdog"), dict(deploymentId="other"), dict(mode="paused")):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                release.route_timestamp(observed | patch, "pending", "deployed", "ops01:resumed")

    def test_index_approval_binds_recent_read_only_measurement(self):
        record = dict(candidate_sha=CANDIDATE, serving_sha=SERVING, classification="sensitive",
                      approved_by="release-operator", production_approved=True,
                      scope="pending-registration-audit-time-index", index_measured_at=NOW.isoformat(),
                      release_backup_id="b" * 64, index_max_documents=200, index_max_storage_bytes=50000,
                      index_min_free_bytes=1000000)
        self.assertEqual(release.verify_index_approval(record, CANDIDATE, SERVING, NOW), [200, 50000, 1000000])
        with self.assertRaises(ValueError):
            release.verify_index_approval(record, CANDIDATE, SERVING, NOW + dt.timedelta(hours=25))


if __name__ == "__main__":
    unittest.main()
