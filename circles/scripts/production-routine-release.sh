#!/usr/bin/env bash
# Source from deploy-genesis2.sh while it owns the production maintenance lock.
# This file has no executable entry point, lock override, or caller-provided target.

routine_verify() {
  python3 -I "$APP_DIR/scripts/verify-production-release.py" "$@"
}

routine_ci() {
  local workflow="$1" job="$2" run id attempt
  local api="https://api.github.com/repos/Social-Systems-Lab/circles/actions"
  local -a github=(curl -q -fsS --proto '=https' --noproxy api.github.com --connect-timeout 5 --max-time 20
    -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28')
  run="$("${github[@]}" \
    "$api/workflows/$workflow/runs?branch=main&event=push&head_sha=$APPROVED_SHA&per_page=10" 2>/dev/null |
    routine_verify workflow "$workflow" "$APPROVED_SHA")" || return 1
  read -r id attempt <<<"$run"
  "${github[@]}" "$api/runs/$id/attempts/$attempt/jobs?per_page=100" 2>/dev/null |
    routine_verify job "$job" "$APPROVED_SHA" || return 1
  printf 'Verified %s job %s, run %s attempt %s.\n' "$workflow" "$job" "$id" "$attempt"
}

routine_recovery() {
  local db_id minio_id layout
  db_id="$("${BASE_COMPOSE[@]}" ps -q db)" || return 1
  minio_id="$("${BASE_COMPOSE[@]}" ps -q minio)" || return 1
  [[ "$db_id" =~ ^[a-f0-9]{12,64}$ && "$minio_id" =~ ^[a-f0-9]{12,64}$ ]] || return 1
  layout="$(docker inspect "$active_container_id" "$db_id" "$minio_id" | routine_verify storage)" || return 1
  local result
  result="$(bash "$APP_DIR/scripts/production-release-recovery.sh" "$layout")" || return 1
  read -r ROUTINE_RECOVERY_FINGERPRINT ROUTINE_BACKUP_ID <<<"$result"
  [[ "$ROUTINE_RECOVERY_FINGERPRINT" =~ ^[a-f0-9]{64}$ && "$ROUTINE_BACKUP_ID" =~ ^[a-f0-9]{64}$ ]]
}

routine_check_recovery() {
  systemctl is-enabled --quiet kamooni-backup.timer && systemctl is-active --quiet kamooni-backup.timer ||
    fail "the production backup timer is not enabled and active"
  routine_recovery || fail "routine backup or storage evidence unavailable; see the OPS01 recovery runbook"
  ROUTINE_REHEARSAL_ID="$(routine_verify rehearsal /root/circles/release-approvals/restore-rehearsal.json \
    "$ROUTINE_RECOVERY_FINGERPRINT")" ||
    fail "routine restore rehearsal is missing, expired, or has a different recovery fingerprint"
}

routine_approval() {
  routine_verify approval "/root/circles/release-approvals/$APPROVED_SHA.json" \
    "$APPROVED_SHA" "$ACTIVE_PAUSED_SHA" routine ||
    fail "no protected routine approval for the exact candidate and currently serving SHA"
}

routine_verify_origin() {
  timeout 60s git fetch --no-tags origin "refs/heads/main:refs/remotes/origin/main" ||
    fail "could not refresh origin/main for the routine release"
  [[ "$(git rev-parse refs/remotes/origin/main)" == "$APPROVED_SHA" ]] ||
    fail "origin/main moved away from the approved routine SHA"
}

routine_audit() {
  local event="$1"
  logger -t kamooni-ops01 -- \
    "event=$event candidate=$APPROVED_SHA serving=${ACTIVE_PAUSED_SHA:-unknown} run=${ROUTINE_OWNER:-unassigned} backup=${ROUTINE_BACKUP_ID:-unknown} rehearsal=${ROUTINE_REHEARSAL_ID:-unknown}"
}

routine_preflight() {
  if [[ "$RECOVERY_EVIDENCE_ONLY" == false ]]; then
    routine_verify_origin
    application_sha_is_ancestor "$ACTIVE_PAUSED_SHA" "$APPROVED_SHA" ||
      fail "the serving SHA is not an ancestor of the approved routine release"
    routine_approval
    git diff --name-only --no-renames -z "$ACTIVE_PAUSED_SHA" "$APPROVED_SHA" -- |
      routine_verify paths || fail "release contains changes that require supervised classification"
    git diff --quiet HEAD "$APPROVED_SHA" -- circles/deploy-genesis2.sh circles/scripts circles/Dockerfile.registration-ops \
      circles/docker-compose.yml 'circles/docker-compose.production-*.yml' ||
      fail "the checkout's deployment tooling differs from the routine candidate"
    routine_ci build-check.yml build && routine_ci production-staging-isolation.yml production-isolation ||
      fail "required GitHub main-push jobs are missing, unsuccessful, or unavailable for the approved SHA"
  fi
  verify_external_version "$ACTIVE_PAUSED_SHA" || fail "public version does not match the serving production image"
  if [[ "$RECOVERY_EVIDENCE_ONLY" == true ]]; then
    routine_recovery || fail "backup or storage evidence unavailable"
    printf 'Recovery fingerprint: %s\nEligible backup: %s\n' "$ROUTINE_RECOVERY_FINGERPRINT" "$ROUTINE_BACKUP_ID"
    exit 0
  fi
  routine_check_recovery
  ROUTINE_OWNER="ops01-$(openssl rand -hex 16)"
  [[ "$ROUTINE_OWNER" =~ ^ops01-[a-f0-9]{32}$ ]] || fail "could not generate routing ownership ID"
  routine_audit preflight || fail "could not record routine release preflight"
}

routine_ops() {
  [[ "$(docker image inspect --format '{{.Id}}' "circles-registration-ops:$GIT_SHA")" == "$ROUTINE_OPERATOR_IMAGE_ID" ]] ||
    return 1
  DOCKER_DEADLINE=20s MONGODB_URI="$APP_MONGODB_URI" REGISTRATION_DEPLOYMENT_ID="$PAUSED_DEPLOYMENT_ID" \
    "${OPS_COMPOSE[@]}" run --rm --no-deps --pull never -T registration_ops "$@" 2>/dev/null
}

routine_route_record() {
  routine_ops route-status </dev/null
}

routine_owned_route() {
  local mode="$1" phase="$2" deployment=""
  [[ "$mode" != pending ]] || deployment="$PAUSED_DEPLOYMENT_ID"
  routine_verify route "$mode" "$deployment" "$ROUTINE_OWNER:$phase"
}

routine_transition() {
  local action="$1" timestamp="$2" previous_actor="${3:-}"
  [[ "$(docker image inspect --format '{{.Id}}' "circles-registration-ops:$GIT_SHA")" == "$ROUTINE_OPERATOR_IMAGE_ID" ]] ||
    return 1
  printf '%s\n' "$routine_operator_token" |
    DOCKER_DEADLINE=20s MONGODB_URI="$APP_MONGODB_URI" REGISTRATION_DEPLOYMENT_ID="$PAUSED_DEPLOYMENT_ID" \
      REGISTRATION_ROUTING_OPERATOR_TOKEN_SHA256="$routine_operator_verifier" \
      "${OPS_COMPOSE[@]}" run --rm --no-deps --pull never -T \
        -e REGISTRATION_ROUTING_OPERATOR_TOKEN_SHA256 registration_ops routine-route \
        --action "$action" --owner "$ROUTINE_OWNER" --at "$timestamp" --previous-actor "$previous_actor" \
        >/dev/null 2>&1
}

routine_pause() {
  local before original_actor original_at
  routine_verify_origin
  routine_approval
  routine_check_recovery
  require_unchanged_paused_configuration
  [[ "$(application_container_id)" == "$active_container_id" &&
     "$(active_application_image_id "$active_container_id")" == "$active_image_id" ]] ||
    fail "serving application changed during routine preparation"
  verify_application_http_sha "$active_container_id" "$ACTIVE_PAUSED_SHA" &&
    verify_external_version "$ACTIVE_PAUSED_SHA" ||
    fail "serving version changed during routine preparation"
  before="$(routine_route_record)" || fail "could not read routing before routine pause"
  original_at="$(routine_verify route pending "$PAUSED_DEPLOYMENT_ID" "" <<<"$before")" ||
    fail "routine deployment requires the current active onboarding deployment; use supervised recovery"
  original_actor="$(routine_verify actor <<<"$before")" ||
    fail "current routing actor is invalid"
  [[ -r /dev/tty ]] || fail "a terminal is required for the routing operator token"
  unset routine_operator_token
  ulimit -c 0
  read -r -s -t 300 -p 'Routing operator token: ' routine_operator_token </dev/tty ||
    fail "routing operator authorization timed out"
  printf '\n' >/dev/tty
  routine_operator_verifier="$("$OPERATOR_VERIFIER_VALIDATOR" "$ROUTING_OPERATOR_VERIFIER_FILE")" ||
    fail "could not read the protected routing operator verifier"
  printf '%s' "$routine_operator_token" | python3 "$ACTIVATION_VALIDATOR" token-separation "$ACTIVATION_ENV_FILE" >/dev/null ||
    fail "routing operator credential is invalid"
  routine_approval
  routine_audit pause_started || fail "could not record routine pause intent"
  ROUTINE_PAUSE_ATTEMPTED=true
  routine_transition pause "$original_at" "$original_actor" ||
    fail "routine pause was rejected or its outcome is uncertain"
  ROUTINE_PAUSED_AT="$(routine_route_record | routine_owned_route paused paused)" ||
    fail "could not confirm this release owns the pause"
  printf 'Onboarding paused. Waiting at least five minutes for in-flight work.\n'
  sleep 300
  verify_registration_routing_paused paused-drained && require_paused_operations_idle ||
    fail "owned pause, drain, or idle identity operations could not be verified"
}

routine_watchdog() {
  local resume_at="$1" attempt
  # The scheduled watchdog may already hold its lease. Allow it to finish and
  # require a durable sample from at or after this release's resume timestamp.
  for attempt in 1 2 3 4 5 6; do
    routine_route_record | routine_owned_route pending resumed >/dev/null || return 1
    "${BASE_COMPOSE[@]}" exec -T cron sh -lc \
      'curl -fsS --max-time 20 -H "Authorization: Bearer $CRON_SECRET" http://circles:3000/api/cron/onboarding-watchdog >/dev/null' \
      >/dev/null 2>&1 || return 1
    if routine_ops operations-status --users-dir /circles/users </dev/null |
      routine_verify watchdog "$resume_at"; then
      return 0
    fi
    sleep 10
  done
  return 1
}

routine_verify_signup() {
  local signup pilot
  local -a request=(curl -q -fsS --proto '=https' --noproxy kamooni.org --connect-timeout 5 --max-time 15)
  signup="$("${request[@]}" --max-filesize 2097152 https://kamooni.org/signup 2>/dev/null)" || return 1
  [[ "$signup" == *'id="pending-email"'* ]] || return 1
  pilot="$("${request[@]}" --max-filesize 2097152 --write-out '\n%{http_code} %{redirect_url}' \
    https://kamooni.org/signup/pilot 2>/dev/null)" || return 1
  # Next.js may render its redirect after the HTTP response has started.
  case "$pilot" in
    *$'\n307 https://kamooni.org/signup'|*$'\n308 https://kamooni.org/signup') return 0 ;;
    *$'\n200 ')
      [[ "$pilot" == *'id="__next-page-redirect" http-equiv="refresh" content="1;url=/signup"'* &&
         "$pilot" == *'NEXT_REDIRECT;replace;/signup;307;'* ]]
      ;;
    *) return 1 ;;
  esac
}

routine_resume() {
  local resumed_at
  require_paused_replacement_ready
  routine_audit resume_started || fail "could not record routine resume intent"
  ROUTINE_RESUME_ATTEMPTED=true
  routine_transition resume "$ROUTINE_PAUSED_AT" || fail "routine resume was rejected or its outcome is uncertain"
  resumed_at="$(routine_route_record | routine_owned_route pending resumed)" ||
    fail "could not confirm this release reactivated onboarding"
  routine_watchdog "$resumed_at" || fail "post-resume watchdog or routing verification failed"
  if ! verify_paused_application_runtime "$KAMOONI_DEPLOY_IMAGE_ID" || ! verify_external_version; then
    ROUTINE_RUNTIME_UNCONFIRMED=true
    fail "post-resume runtime verification failed"
  fi
  routine_verify_signup || fail "public signup did not return the expected active registration routes"
  routine_route_record | routine_owned_route pending resumed >/dev/null ||
    fail "routing changed after onboarding was reactivated"
  routine_audit verified || fail "could not record successful routine verification"
  ROUTINE_VERIFIED=true
  unset routine_operator_token routine_operator_verifier
}

routine_failure() {
  local record="" observed="unknown" resumed_at="" mode
  set +e
  if [[ "$ROUTINE_PAUSE_ATTEMPTED" == true ]]; then
    record="$(routine_route_record)" || record=""
    if [[ "$ROUTINE_RESUME_ATTEMPTED" == true ]]; then
      if routine_owned_route paused paused <<<"$record" >/dev/null 2>&1; then
        # Invalidate the original resume predicate even if its command starts late.
        routine_transition seal "$ROUTINE_PAUSED_AT"
        record="$(routine_route_record)" || record=""
      fi
      if resumed_at="$(routine_owned_route pending resumed <<<"$record" 2>/dev/null)"; then
        # The write result is deliberately ignored here. Re-read actual state.
        routine_transition contain "$resumed_at"
        record="$(routine_route_record)" || record=""
      fi
      if [[ "$ROUTINE_RUNTIME_UNCONFIRMED" == true ]]; then
        echo "Routine recovery: runtime verification failed; stopping public access and the application." >&2
        close_public_access
        stop_unverified_application
      elif ! routine_verify route paused "" "" <<<"$record" >/dev/null 2>&1 ||
        routine_owned_route paused paused <<<"$record" >/dev/null 2>&1; then
        echo "Routine recovery: paused routing is unconfirmed; containing public access." >&2
        close_public_access || stop_unverified_application
      fi
    elif [[ -z "$record" ]] || { [[ -n "$ROUTINE_PAUSED_AT" ]] &&
      ! routine_verify route paused "" "" <<<"$record" >/dev/null 2>&1; }; then
      echo "Routine recovery: a safe pause could not be confirmed; containing public access." >&2
      close_public_access || stop_unverified_application
    fi
    for mode in paused pending legacy; do
      local deployment=""
      [[ "$mode" != pending ]] || deployment="$PAUSED_DEPLOYMENT_ID"
      if routine_verify route "$mode" "$deployment" "" <<<"$record" >/dev/null 2>&1; then
        observed="$mode"
        break
      fi
    done
  fi
  unset routine_operator_token routine_operator_verifier
  if [[ "$ROUTINE_PAUSE_ATTEMPTED" == true ]]; then
    local app="unknown" nginx="unknown" id
    if service_is_stopped circles; then
      app="stopped"
    elif id="$(application_container_id)"; then
      if verify_application_http_sha "$id" "$APPROVED_SHA"; then app="candidate-responding"
      elif verify_application_http_sha "$id" "$ACTIVE_PAUSED_SHA"; then app="previous-responding"
      else app="running-unverified"; fi
    fi
    if service_is_stopped nginx; then
      nginx="stopped"
    elif [[ -n "$("${BASE_COMPOSE[@]}" ps --status running -q nginx)" ]]; then
      nginx="running"
    fi
    printf 'Routine recovery observed: routing=%s application=%s nginx=%s.\n' "$observed" "$app" "$nginx" >&2
    echo "Use production-onboarding-control.sh status and the OPS01 recovery runbook before any retry or routing change." >&2
    routine_audit "failed-$observed-$app-$nginx" || echo "Could not record routine failure in the journal." >&2
  else
    routine_audit failed-before-pause || true
  fi
}
