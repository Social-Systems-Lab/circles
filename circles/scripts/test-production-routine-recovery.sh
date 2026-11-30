#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
source "$APP_DIR/scripts/production-routine-release.sh"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT

scenario() (
  local name="$1"
  ROUTINE_OWNER=ops01-00000000000000000000000000000001
  ROUTINE_PAUSED_AT=2026-11-30T10:00:00.000Z
  PAUSED_DEPLOYMENT_ID=test-deployment
  APPROVED_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  ACTIVE_PAUSED_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  ROUTINE_RESUME_ATTEMPTED=false
  ROUTINE_PAUSE_ATTEMPTED=true
  ROUTINE_RUNTIME_UNCONFIRMED=false
  KAMOONI_DEPLOY_IMAGE_ID=sha256:fixture
  printf 'paused\n' >"$fixture/state"
  : >"$fixture/calls"

  route_state() { cat "$fixture/state"; }
  routine_route_record() {
    case "$(route_state)" in
      paused)  printf '{"mode":"paused","deploymentId":null,"updatedAt":"%s","updatedBy":"%s:paused"}\n' "$ROUTINE_PAUSED_AT" "$ROUTINE_OWNER" ;;
      contained) printf '{"mode":"paused","deploymentId":null,"updatedAt":"2026-11-30T10:05:00.000Z","updatedBy":"%s:contained"}\n' "$ROUTINE_OWNER" ;;
      pending) printf '{"mode":"pending","deploymentId":"%s","updatedAt":"2026-11-30T10:05:00.000Z","updatedBy":"%s:resumed"}\n' "$PAUSED_DEPLOYMENT_ID" "$ROUTINE_OWNER" ;;
      watchdog) printf '{"mode":"paused","deploymentId":null,"updatedAt":"2026-11-30T10:05:00.000Z","updatedBy":"onboarding-watchdog"}\n' ;;
      unrelated) printf '{"mode":"paused","deploymentId":null,"updatedAt":"2026-11-30T10:05:00.000Z","updatedBy":"other-operator"}\n' ;;
      *) return 1 ;;
    esac
  }
  require_paused_replacement_ready() {
    routine_route_record | routine_owned_route paused paused >/dev/null || fail "pause unowned"
    [[ "$name" != locks ]] || fail "active provisioning lock"
  }
  routine_transition() {
    echo "$1" >>"$fixture/calls"
    case "$1:$name" in
      resume:lost-response) echo pending >"$fixture/state"; return 1 ;;
      resume:lost-no-write|resume:seal-fails) return 1 ;;
      resume:unknown) echo unknown >"$fixture/state"; return 1 ;;
      resume:*) echo pending >"$fixture/state" ;;
      seal:seal-fails) return 1 ;;
      contain:*|seal:*) echo contained >"$fixture/state" ;;
    esac
  }
  routine_watchdog() {
    case "$name" in
      watchdog-pause) echo watchdog >"$fixture/state"; return 1 ;;
      watchdog-error) return 1 ;;
    esac
  }
  routine_audit() { echo "$1" >>"$fixture/calls"; }
  close_public_access() { echo closed >>"$fixture/calls"; }
  stop_unverified_application() { echo stopped >>"$fixture/calls"; }
  service_is_stopped() { return 0; }
  verify_paused_application_runtime() { return 0; }
  verify_external_version() { [[ "$name" != runtime-error ]]; }
  routine_verify_signup() { [[ "$name" != signup-error ]]; }
  fail() { routine_failure; exit 1; }
  [[ "$name" != unrelated ]] || echo unrelated >"$fixture/state"
  routine_resume
)

expect() {
  local name="$1" expected="$2" calls="$3" status=0
  (scenario "$name") >"$fixture/output" 2>&1 || status=$?
  if [[ "$expected" == success ]]; then
    [[ "$status" -eq 0 ]]
  else
    [[ "$status" -ne 0 ]]
    grep -q 'Routine recovery observed:' "$fixture/output"
  fi
  [[ "$(cat "$fixture/calls")" == "$calls" ]]
}

expect success success $'resume_started\nresume\nverified'
expect locks failure 'failed-paused-stopped-stopped'
expect unrelated failure 'failed-paused-stopped-stopped'
expect lost-no-write failure $'resume_started\nresume\nseal\nfailed-paused-stopped-stopped'
expect seal-fails failure $'resume_started\nresume\nseal\nclosed\nfailed-paused-stopped-stopped'
expect lost-response failure $'resume_started\nresume\ncontain\nfailed-paused-stopped-stopped'
expect watchdog-error failure $'resume_started\nresume\ncontain\nfailed-paused-stopped-stopped'
expect watchdog-pause failure $'resume_started\nresume\nfailed-paused-stopped-stopped'
expect runtime-error failure $'resume_started\nresume\ncontain\nclosed\nstopped\nfailed-paused-stopped-stopped'
expect signup-error failure $'resume_started\nresume\ncontain\nfailed-paused-stopped-stopped'
expect unknown failure $'resume_started\nresume\nclosed\nfailed-unknown-stopped-stopped'
printf '%s\n' 'OPS01 routine success and ten failure scenarios passed.'
