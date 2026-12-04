#!/usr/bin/env bash
# Sourced only by the guarded, disposable production-topology rehearsal.

cleanup_ops01_rehearsal() {
    if [[ -f "$CONTROL_DIR/owns-ops01-fixtures" ]]; then
        rm -rf /root/kamooni-backup-config
        rm -f /usr/local/sbin/kamooni-backup
    fi
}

install_ops01_fixtures() {
    [[ ! -e /root/kamooni-backup-config && ! -e /usr/local/sbin/kamooni-backup ]] ||
        fail "refusing to overwrite backup fixtures"
    touch "$CONTROL_DIR/owns-ops01-fixtures"
    install -d -m 700 /root/kamooni-backup-config /root/circles/release-approvals
    install -m 755 "$APP_DIR/scripts/kamooni-backup/kamooni-backup.sh" /usr/local/sbin/kamooni-backup
    (
        umask 077
        printf 'synthetic backup coverage\n' >/root/kamooni-backup-config/backup.conf
        printf 'uri: synthetic\n' >/root/kamooni-backup-config/mongo.yaml
        printf 'synthetic\n' >/root/kamooni-backup-config/restic.pass
        printf 'RESTIC_REPOSITORY=s3:fixture\nAWS_ACCESS_KEY_ID=fixture\nAWS_SECRET_ACCESS_KEY=fixture\n' \
            >/root/kamooni-backup-config/restic.env
    )
    cat >"$CONTROL_DIR/bin/hostname" <<'BASH'
#!/usr/bin/env bash
if [[ "$*" == "-s" ]]; then echo kamooniorg; else exec /usr/bin/hostname "$@"; fi
BASH
    cat >"$CONTROL_DIR/bin/logger" <<'BASH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$REHEARSAL_DOCKER_FAULTS/routine-journal"
BASH
    cat >"$CONTROL_DIR/bin/systemctl" <<'BASH'
#!/usr/bin/env bash
case "$1" in
    is-enabled|is-active) exit 0 ;;
    cat) echo 'synthetic backup service and timer' ;;
    *) exit 1 ;;
esac
BASH
    cat >"$CONTROL_DIR/bin/restic" <<'BASH'
#!/usr/bin/env bash
case "$3" in
    cat) printf '{"id":"%064d"}\n' 1 ;;
    snapshots)
        age='1 hour ago'
        [[ ! -f "$REHEARSAL_DOCKER_FAULTS/stale-backup" ]] || age='29 hours ago'
        printf '[{"id":"%064d","hostname":"kamooni","tags":["kamooni-daily","kamooni-%s.ABCDEFGH"],"time":"%s"}]\n' \
            2 "$(date -u -d "$age" +%Y%m%dT%H%M%SZ)" "$(date -u -d '2 minutes ago' +%FT%TZ)"
        ;;
    *) exit 1 ;;
esac
BASH
    cat >"$CONTROL_DIR/bin/curl" <<'PY'
#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
from urllib.parse import parse_qs, urlsplit

target = urlsplit(sys.argv[-1])
if target.hostname != "api.github.com":
    os.execv("/usr/bin/curl", sys.argv)
control = Path(os.environ["REHEARSAL_DOCKER_FAULTS"])
sha = (control / "routine-candidate").read_text().strip()
workflows = {"build-check.yml": (31, "build"), "production-staging-isolation.yml": (32, "production-isolation")}
repo = {"full_name": "Social-Systems-Lab/circles"}
parts = target.path.split("/")
if parts[1:5] != ["repos", "Social-Systems-Lab", "circles", "actions"]:
    sys.exit(1)
if parts[5] == "workflows":
    query = parse_qs(target.query)
    assert query["head_sha"] == [sha] and query["event"] == ["push"] and query["branch"] == ["main"]
    workflow = parts[6]
    run, _ = workflows[workflow]
    result = {"head_sha": sha, "event": "push", "head_branch": "main", "path": f".github/workflows/{workflow}",
              "repository": repo, "head_repository": repo, "status": "completed", "conclusion": "success",
              "id": run, "run_attempt": 1}
    print(json.dumps({"workflow_runs": [] if (control / "missing-ci").exists() else [result]}))
else:
    job, = (name for run, name in workflows.values() if run == int(parts[6]))
    print(json.dumps({"total_count": 1, "jobs": [{
        "head_sha": sha, "name": job, "status": "completed", "conclusion": "success"
    }]}))
PY
    cat >"$CONTROL_DIR/bin/sleep" <<'BASH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" != 300 ]]; then exec /usr/bin/sleep "$@"; fi
control="$REHEARSAL_DOCKER_FAULTS"
if flock -n /run/lock/circles-production-docker.lock true; then
    echo 'Routine release did not retain the shared maintenance lock' >&2
    exit 1
fi
touch "$control/routine-lock-held"
if [[ -f "$control/route-drift" ]]; then
    db="$("$REHEARSAL_REAL_DOCKER" ps -q --filter label=com.docker.compose.service=db)"
    "$REHEARSAL_REAL_DOCKER" exec "$db" mongosh "$REHEARSAL_MONGO_URI" --quiet --eval '
db.registrationRouting.updateOne({_id:"registration-routing",mode:"paused"},{$set:{updatedBy:"other-operator"}})
' >/dev/null
fi
BASH
    cat >"$CONTROL_DIR/ops01-docker-faults.sh" <<'BASH'
routine_fixture_mongo() {
    local db
    db="$("$REHEARSAL_REAL_DOCKER" ps -q --filter label=com.docker.compose.service=db)"
    "$REHEARSAL_REAL_DOCKER" exec "$db" mongosh "$REHEARSAL_MONGO_URI" --quiet --eval "$1"
}
if [[ " $* " == *" registration_ops routine-route "* ]] &&
    grep -Fqf "$faults/.operator-token" <<<"$*"; then
    echo 'Routine cutover passed its token in arguments' >&2
    exit 1
fi
case " $* " in
    *" registration_ops routine-route --action pause "*)
        "$REHEARSAL_REAL_DOCKER" image inspect circles-circles:latest circles-cron:latest "circles-registration-ops:$GIT_SHA" >/dev/null
        "$REHEARSAL_REAL_DOCKER" "$@"
        # Age the synthetic pause before its first observation. All subsequent
        # comparisons, including the real drain validator, use this stored date.
        routine_fixture_mongo '
const result=db.registrationRouting.updateOne({_id:"registration-routing",mode:"paused"},
  {$set:{updatedAt:new Date(Date.now()-300000)}});
quit(result.matchedCount===1 ? 0 : 1);' >/dev/null
        exit ;;
    *" registration_ops routine-route --action resume "*)
        if [[ -f "$faults/resume-no-write" ]]; then exit 1; fi
        if [[ -f "$faults/resume-response-lost" ]]; then
            "$REHEARSAL_REAL_DOCKER" "$@"
            exit 1
        fi ;;
    *" exec -T cron "*"onboarding-watchdog"*)
        "$REHEARSAL_REAL_DOCKER" "$@"
        if [[ "$(routine_fixture_mongo '
const route=db.registrationRouting.findOne({_id:"registration-routing"});
print(route.mode==="pending" && route.updatedBy.endsWith(":resumed") ? "active" : "paused");')" == active ]]; then
            if [[ -f "$faults/post-resume-watchdog-failure" ]]; then exit 1; fi
            if [[ -f "$faults/post-resume-watchdog-pause" ]]; then
                routine_fixture_mongo '
db.registrationRouting.updateOne({_id:"registration-routing",mode:"pending"},
  {$set:{mode:"paused",deploymentId:null,updatedAt:new Date(),updatedBy:"onboarding-watchdog"}});
' >/dev/null
                exit 1
            fi
            routine_fixture_mongo '
const route=db.registrationRouting.findOne({_id:"registration-routing"});
const now=new Date();
db.onboardingWatchdogState.replaceOne({_id:"onboarding-watchdog"},
  {_id:"onboarding-watchdog",schemaVersion:2,deploymentId:route.deploymentId,
   lastAttemptAt:now,lastSuccessfulRunAt:now,lastLevel:"healthy"},{upsert:true});' >/dev/null
        fi
        exit ;;
esac
BASH
    chmod 755 "$CONTROL_DIR/bin/"{curl,hostname,logger,restic,sleep,systemctl}
    export REHEARSAL_MONGO_URI
    touch "$CONTROL_DIR/routine-enabled"
}

ops01_approval() {
    local candidate="$1" serving="$2" classification="${3:-routine}"
    printf '%s\n' "$candidate" >"$CONTROL_DIR/routine-candidate"
    (
        umask 077
        printf '{"candidate_sha":"%s","serving_sha":"%s","classification":"%s","approved_by":"rehearsal","production_approved":true}\n' \
            "$candidate" "$serving" "$classification" >"/root/circles/release-approvals/$candidate.json"
    )
}

run_ops01_rehearsal_release() {
    local log="$1" candidate="$2"
    (
        cd "$EXPECTED_REPO_DIR"
        export PATH="$CONTROL_DIR/bin:$PATH"
        run_pty_command "$CONTROL_DIR/routine.responses" "$DEPLOY_SCRIPT" main --routine "$candidate"
    ) >"$log" 2>&1
}

expect_ops01_failure() {
    local name="$1" candidate="$2" reason="$3" log="$CONTROL_DIR/ops01-$1.log"
    if run_ops01_rehearsal_release "$log" "$candidate"; then fail "OPS01 accepted $name"; fi
    grep -Fq "$reason" "$log" || { tail -30 "$log" >&2; fail "OPS01 $name did not reach its guard"; }
    ! grep -Fqf "$CONTROL_DIR/.operator-token" "$log" || fail "OPS01 disclosed the synthetic routing token"
    printf 'OPS01 rejected %s.\n' "$name"
}

set_ops01_fixture_route() {
    local mode="$1" deployment
    deployment="$(sed -n 's/^REGISTRATION_DEPLOYMENT_ID=//p' "$SECRET_DIR/activation.env")"
    "${BASE_COMPOSE[@]}" exec -T db mongosh "$REHEARSAL_MONGO_URI" --quiet --eval "
const mode='$mode';
db.registrationRouting.updateOne({_id:'registration-routing'},
  {\$set:{mode,deploymentId:mode==='pending'?'$deployment':null,updatedAt:new Date(),updatedBy:'rehearsal-operator'}});
" >/dev/null
}

rehearse_ops01_cutover() {
    local serving="$1" candidate fingerprint backup evidence fault actor
    install_ops01_fixtures
    "${BASE_COMPOSE[@]}" up -d --no-deps minio >/dev/null
    write_response_file "$CONTROL_DIR/routine.responses" $'Routing operator token: \t'"$(cat "$CONTROL_DIR/.operator-token")"
    evidence="$(
        cd "$EXPECTED_REPO_DIR"
        PATH="$CONTROL_DIR/bin:$PATH" "$DEPLOY_SCRIPT" main --recovery-evidence
    )" || fail "OPS01 could not make a recovery evidence fixture"
    fingerprint="$(sed -n 's/^Recovery fingerprint: //p' <<<"$evidence")"
    backup="$(sed -n 's/^Eligible backup: //p' <<<"$evidence")"
    [[ "$fingerprint" =~ ^[a-f0-9]{64}$ && "$backup" =~ ^[a-f0-9]{64}$ ]] || fail "backup fixture metadata missing"
    (
        umask 077
        printf '{"recovery_fingerprint":"%s","snapshot_id":"%s","completed_at":"%s","verified_by":"rehearsal","restore_minutes":1,"server_signing_pair":"absent_preserved_original_did","checks":{"isolated":true,"mongo":true,"app_did_volume":true,"user_did_volume":true,"minio":true,"recovery_config":true,"existing_did_login":true,"chat_and_private_attachment":true}}\n' \
            "$fingerprint" "$backup" "$(date -u +%FT%TZ)" >/root/circles/release-approvals/restore-rehearsal.json
    )
    candidate="$(advance_fake_origin routine-success)"
    expect_ops01_failure unapproved "$candidate" 'no protected routine approval'
    ops01_approval "$candidate" "$serving" sensitive
    expect_ops01_failure sensitive "$candidate" 'no protected routine approval'
    ops01_approval "$candidate" "$serving"
    touch "$EXPECTED_REPO_DIR/routine-untracked"
    expect_ops01_failure dirty-checkout "$candidate" 'dirty working tree'
    rm "$EXPECTED_REPO_DIR/routine-untracked"
    touch "$CONTROL_DIR/missing-ci"
    expect_ops01_failure missing-ci "$candidate" 'required GitHub main-push jobs'
    rm "$CONTROL_DIR/missing-ci"
    touch "$CONTROL_DIR/stale-backup"
    expect_ops01_failure stale-backup "$candidate" 'backup or storage evidence unavailable'
    rm "$CONTROL_DIR/stale-backup"
    cp /root/kamooni-backup-config/backup.conf "$CONTROL_DIR/backup.conf"
    printf 'material config change\n' >>/root/kamooni-backup-config/backup.conf
    expect_ops01_failure changed-backup-layout "$candidate" 'restore rehearsal is missing, expired, or has a different recovery fingerprint'
    cat "$CONTROL_DIR/backup.conf" >/root/kamooni-backup-config/backup.conf
    set_ops01_fixture_route paused
    expect_ops01_failure pre-existing-pause "$candidate" 'serving operator cannot verify active onboarding'
    assert_route paused
    set_ops01_fixture_route pending
    insert_active_locks
    expect_ops01_failure active-locks "$candidate" 'idle identity operations could not be verified'
    assert_route paused
    clear_synthetic_locks
    set_ops01_fixture_route pending
    touch "$CONTROL_DIR/route-drift"
    expect_ops01_failure route-drift "$candidate" 'owned pause, drain'
    rm "$CONTROL_DIR/route-drift"
    assert_route paused
    set_ops01_fixture_route pending
    run_ops01_rehearsal_release "$CONTROL_DIR/ops01-success.log" "$candidate" || {
        tail -45 "$CONTROL_DIR/ops01-success.log" >&2
        fail "routine cutover and reactivation did not succeed"
    }
    ! grep -Fqf "$CONTROL_DIR/.operator-token" "$CONTROL_DIR/ops01-success.log" || fail "OPS01 leaked the synthetic token"
    [[ -f "$CONTROL_DIR/routine-lock-held" ]] || fail "routine lock contention check was not reached"
    assert_route pending
    wait_for_external_version "$candidate" || fail "routine release did not expose the approved version"
    assert_pending_email_preserved
    assert_synthetic_identity_preserved
    serving="$candidate"
    for fault in resume-no-write resume-response-lost post-resume-watchdog-failure post-resume-watchdog-pause; do
        candidate="$(advance_fake_origin "routine-$fault")"
        ops01_approval "$candidate" "$serving"
        touch "$CONTROL_DIR/$fault"
        expect_ops01_failure "$fault" "$candidate" 'Routine recovery observed: routing=paused application=candidate-responding nginx=running'
        rm "$CONTROL_DIR/$fault"
        assert_route paused
        actor="$("${BASE_COMPOSE[@]}" exec -T db mongosh "$REHEARSAL_MONGO_URI" --quiet --eval '
print(db.registrationRouting.findOne({_id:"registration-routing"}).updatedBy);')"
        if [[ "$fault" == post-resume-watchdog-pause ]]; then
            [[ "$actor" == onboarding-watchdog ]] || fail "OPS01 replaced the watchdog-owned pause"
        else
            [[ "$actor" =~ ^ops01-[a-f0-9]{32}:contained$ ]] || fail "OPS01 did not invalidate the failed resume"
        fi
        GIT_SHA="$candidate" run_pty_wrapper "$CONTROL_DIR/route.responses" route-set paused pending activation REHEARSAL >/dev/null
        assert_route pending
        serving="$candidate"
    done
    ! grep -Fqf "$CONTROL_DIR/.operator-token" "$CONTROL_DIR/routine-journal" || fail "OPS01 journal leaked the synthetic token"
    printf '%s\n' 'Disposable OPS01 production-topology cutover, resume containment, and supervised fallback passed.'
}
