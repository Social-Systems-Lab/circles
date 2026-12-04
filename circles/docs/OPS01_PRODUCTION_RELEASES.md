# OPS01 production releases

Use this runbook on Cleura host `kamooniorg` as root. Review the complete diff from the **serving** SHA to the candidate and record both in the approval. Approval to merge and approval to deploy are separate. Use the highest applicable class.

| Class | Release requirements |
| --- | --- |
| Routine | Compatible application changes with no sensitive or infrastructure impact. Require staging evidence under the Dev → Main checklist, successful main-push Build Check and Production Isolation jobs for the approved SHA, a complete off-host backup captured within 28 hours, and a qualifying isolated rehearsal within 30 days. The routine command guards the release and restores the existing active onboarding deployment. |
| Sensitive | Auth, DID, permissions, onboarding, watchdog, deployment tooling or a bounded additive index. Require a fresh release-window backup, targeted isolated validation, explicit release and reactivation approval, and supervised production verification. Use the existing [paused deployment and canary](PRODUCTION_ONBOARDING_ACTIVATION.md#deploy-while-routing-is-paused). |
| High-risk | Data conversion or deletion, an incomplete chat schema migration, changes to storage or infrastructure, or uncertain compatibility with the serving release. Require an approved maintenance and recovery plan, a fresh consistent backup with writers stopped where necessary, and an isolated restoration of that backup. Review which images can safely write the resulting schema before opening traffic. |

The routine command accepts application source and public asset changes, with protected paths excluded. A reviewer must assess the behaviour of ordinary-looking application changes too. Unclassified changes and changes that span classes use supervised review.

## Routine release

The initial rollout of OPS01 itself is sensitive. Follow the [supervised bootstrap](#first-supervised-release-with-pr-131). Enable the existing daily backup timer and provision the root-owned mode-`0700` directory `/root/circles/release-approvals` and a qualifying restoration receipt before the first routine run. Provide outbound HTTPS access to GitHub's public API and the configured Restic repository. The workflow checks use the public API without GitHub credentials. An unreachable API, rate limit, missing job, or unsuccessful latest run blocks the release.

The approver records a routine release after reviewing the complete diff, staging evidence, and the exact candidate's main-push checks. On `kamooniorg`:

```bash
cd /root/circles/circles && python3 -I circles/scripts/verify-production-release.py record-routine-approval
```

Enter the candidate SHA, the verified serving SHA, and approver name at the prompts. The command requires explicit production approval and creates a new protected record. If release scope or the serving release changes, a release approver must review the new diff and retire the old record before issuing a replacement.

In a durable terminal session on `kamooniorg`, enter the same approved full SHA when prompted:

```bash
cd /root/circles/circles && read -r -p 'Approved full SHA: ' approved_sha && ./circles/deploy-genesis2.sh main --routine "$approved_sha"
```

The command holds the production maintenance lock throughout. It checks the serving image and public SHA, fast-forwards the clean checkout, and builds the app, operator and cron before requesting the routing token once. It checks production isolation and database compatibility, preserves the old image locally, then pauses and drains the current onboarding deployment for at least five minutes. The cutover rechecks the same pause, active locks and reconciliation. Internal and public SHA, image, activation settings and authenticated cron must be healthy before reactivation. The same onboarding deployment resumes only by atomic comparison with this run's pause. The command checks a fresh watchdog result and public signup routing after resuming.

## Recovery

Read the phase, observed routing, application and NGINX state printed by the command. The journal tag `kamooni-ops01` also records the release, previous SHA, backup and rehearsal IDs, and sanitized result. A checkout/image mismatch after a build failure can be expected because the checkout may have fast-forwarded while the previous app is still serving.

- **Before pause.** Fix the reported prerequisite and retry the approved command while the serving SHA still matches. A moved `origin/main` requires a new release review.
- **After pause, before resume.** Use the [onboarding status and recovery procedure](PRODUCTION_ONBOARDING_ACTIVATION.md#deploy-while-routing-is-paused). Leave an owned or unrelated pause in place for operator review. If the old app is still serving or a verified candidate is private, correct the prerequisite and use the separately approved supervised paused deploy. If the app is stopped or a candidate never verified, use the documented offline recovery path.
- **Resume result uncertain or watchdog/signup fails.** The command reads actual routing. It re-pauses its own resumed route or invalidates its original pause predicate so a delayed resume cannot reopen it. It reads back the result and contains public ingress when it cannot establish safe paused routing. A watchdog or operator pause requires diagnosis and a fresh decision to reactivate. If the process or server dies before it can report, check actual Docker, public version and routing state before any further action. An old image rollback requires confirmed schema compatibility and separate approval.

## Periodic restoration rehearsal

Follow the [full Restic restore procedure](KAMOONI_BACKUP.md#restore-one-complete-snapshot) at least every 30 days and after a material change to backup coverage, recovery tooling or storage. Verify MongoDB and its authentication, both DID volumes, MinIO and private object access, and the recovery configuration on an isolated system. Verify an existing account's unchanged DID and login, a chat and a private attachment. Record elapsed recovery time and the disposition of the historical server signing keys. The online backup can capture components at different moments. If the original server signing pair is absent, preserve the original MongoDB server DID and leave the keys absent.

Capture the recovery fingerprint and eligible backup ID when selecting the rehearsal snapshot, before copying it onto isolated infrastructure:

```bash
cd /root/circles/circles && ./circles/deploy-genesis2.sh main --recovery-evidence
```

The fingerprint covers the installed backup job and systemd definitions, source configuration, Restic repository identity, live data mounts and their backing filesystems, and Mongo and MinIO images. Changing one invalidates an older receipt. If a material external dependency changes outside that inventory, retire the receipt until recovery is rehearsed again.

The verifier expects this format in the root-owned `/root/circles/release-approvals/restore-rehearsal.json` with mode `0600` or `0400`. Record actual evidence from the isolated restore. Keep a copy in the off-host recovery records.

```json
{
  "snapshot_id": "full verified Restic snapshot ID",
  "recovery_fingerprint": "fingerprint recorded for this rehearsal",
  "completed_at": "ISO 8601 completion time with timezone",
  "verified_by": "operator",
  "restore_minutes": 25,
  "server_signing_pair": "absent_preserved_original_did",
  "checks": {
    "isolated": true,
    "mongo": true,
    "app_did_volume": true,
    "user_did_volume": true,
    "minio": true,
    "recovery_config": true,
    "existing_did_login": true,
    "chat_and_private_attachment": true
  }
}
```

Use `original_verified` for a rehearsal that verified the original signing pair. The retained November 29, 2026 evidence for snapshot `904fff26bda3a0eb8b85c2f47297acbd59d35ce0aa9c771ed66de5c309ba98ef` documents an authenticated, isolated restore. MongoDB authentication and indexes, both DID volumes, representative public and private MinIO reads, private access denial, and recovery configuration passed. The Kamooni application stayed off. The record has no restored end-user login with unchanged DID, restored application chat and private attachment check, measured recovery duration, or matching OPS01 recovery fingerprint. The later production canary exercised the live system. The targeted restore does not qualify for the routine gate.

Preserve the limitations record. The original server signing pair and 109 historically missing user credential directories were absent. Of 172 complete user credential sets, 44 showed the historical key-hash divergence while retaining the stored DID. The verification attachment bucket was absent from both the backup and the live inventory, so its objects and access policy were outside the exercise. Keep the original DIDs and leave the missing keys absent.

## First supervised release with PR #131

OPS01 and PR #131 can use one production cutover after both changes reach `main` and the combined SHA passes review, staging validation, and the two exact main-push jobs. An operator grants the sensitive release approval independently, using the existing supervised deployment and backup requirements. The first release uses the serving checkout to pause, then uses the approved candidate checkout for the guarded cutover. It does not require a routine approval or periodic restoration receipt for bootstrap.

Refresh audit sizing read-only and record the bounded index approval before execution. During the same pause and drain, build the candidate operator, prepare the one index on the existing database, deploy the combined SHA, and complete the existing supervised reactivation and canary. Apply the periodic restoration gate when approving the first routine release.

## PR #131 additive audit index

Classify the first release that includes PR #131 as sensitive. On November 30, 2026, production had 188 audit documents, 45,056 bytes of allocated collection storage and 110,592 bytes of existing indexes. MongoDB's volume filesystem reported 31,009,816 KiB free. The `occurredAt_-1` index was absent. The existing compound and TTL indexes were present. Use a new read-only sample at approval time to set conservative document, storage and free-space bounds.

From the approved tooling checkout on `kamooniorg`, with the registration operator image built for that checkout:

```bash
cd /root/circles/circles && ./circles/scripts/production-onboarding-control.sh audit-index-plan
```

For execution, record the exact sensitive release approval with scope `pending-registration-audit-time-index`, `index_measured_at`, `index_max_documents`, `index_max_storage_bytes`, `index_min_free_bytes`, and the fresh `release_backup_id` in the candidate's protected approval file. Preserve the sizing and backup evidence with the approval.

Obtain separate pause approval and use the controller from the serving release's checkout to pause before advancing `main`. After the five-minute drain and idle check, follow the supervised procedure to fast-forward the checkout under the maintenance lock and build the candidate's operator image. Keep the verified previous application running with routing paused. Under that approved maintenance window:

```bash
cd /root/circles/circles && read -r -p 'Approved full SHA: ' approved_sha && ./circles/scripts/production-onboarding-control.sh prepare-audit-index "$approved_sha"
```

This command creates only the non-unique audit-time index and verifies the existing compound and TTL indexes. Resolve a build timeout by checking the read-only plan before retrying. Complete the existing paused deploy, supervised reactivation, Postmark/signup canary, DID verification, and watchdog heartbeat checks. Return later application-only releases to the routine path where eligible.
