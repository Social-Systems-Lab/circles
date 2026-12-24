# Reconciled staging candidate verification

The workflow runs on pushes to the dedicated reconciliation branch only. Every track uses its own ephemeral GitHub-hosted Ubuntu 24.04 amd64 VM and a read-only repository token. Checkout does not persist credentials. The workflow has no environment binding, deployment steps, publishing steps, live service endpoints, secret inputs or artifact uploads. All test identities, storage objects, databases, keys, TLS certificates and recovery archives are disposable.

| Check | Coverage |
| --- | --- |
| infrastructure | Frozen safety suites, production isolation, both Compose configurations, credential and meeting isolation, and the real disposable orphan-removal regression. |
| application | Both exact application builds and the targeted security regressions. The tests that do not use mocks have a loopback-only placeholder database and storage destination. |
| security | Redacted Gitleaks and frozen-baseline dependency advisory comparison. |
| recovery | Exact MinIO availability gate followed by disposable storage, encrypted restore and rollback rehearsal. |

The four matrix entries have no job dependencies and fail-fast is off. Only recovery reads the MinIO image variable. If its gate fails, the check fails and its summary says **BLOCKED**. The three independent checks still run and keep their own results. Three successful checks with recovery blocked constitute partial CI evidence. Full hosted acceptance requires the successful recovery check.

The workflow checks out the frozen infrastructure as a separate detached worktree and checks both application SHAs against their pins. It rejects changes to the frozen infrastructure's `circles` directory. It builds both staging-role Docker images locally from their exact source trees, substituting digest-pinned base references in transient build contexts. It verifies the embedded application SHAs and staging role. Dependency installation uses the frozen Bun lockfiles.

## Coverage and reporting

- Run the frozen Python and shell suites for signed evidence continuity, ledger integrity, failure handling, Compose, onboarding and rollback safety. Run the Compose validators and real stopped-meeting orphan removal reproduction for both pinned applications, including the disposable unprotected control.
- Run the production isolation guard on all three trees. Run the pinned applications' authorization, storage, private media and verification tests. Run the combined application's Repository tests and use Node's test runner for the upload suite.
- Scan the relevant commit ranges with checksum-verified Gitleaks. The existing deterministic HMAC fixture in `circles/scripts/test-staging-compose-config.sh` was flagged by a full directory scan and independently traced to a disposable activation fixture present in the infrastructure baseline. The range scan ignores inherited unchanged lines by design. There is no rule, fingerprint or path exemption for newly introduced content.
- Compare Bun's live advisory results for each frozen lockfile with its baseline during the same run. The infrastructure uses its parent as the baseline, and both applications use the December release. Both application and registration-operator lockfiles are covered. Known MongoDB advisories are identified separately from other inherited results. A new or changed result, or failure to get an advisory report, fails the check. Inherited findings are still reported and require the existing security disposition before staging or production.

## Hosted recovery blocker and image identity

The exact MinIO fixture is available in the existing local Docker Desktop cache. Anonymous lookups on Docker Hub, Quay, ECR Public, Google Mirror and Red Hat Connect did not provide the reviewed index or amd64 manifest. The official GitHub release publishes the application binary and package formats, without an OCI archive. Its version or release binary checksum alone cannot establish the identity of the reviewed container.

| Identity | Digest |
| --- | --- |
| Reviewed multi-platform index | sha256:14cea493d9a34af32f524e538b8346cf79f3321eff8e708c1e2960462bd8936e |
| Exact Linux amd64 manifest | sha256:a1a8bd4ac40ad7881a245bab97323e18f971e4d4cba2c2007ec1bedd21cbaba2 |
| Linux amd64 image configuration | sha256:69b2ec208575b69597784255eec6fa6a2985ee9e1a47f4411a51f7f5fdd193a9 |

The index identifies a platform manifest list. The amd64 manifest identifies the configuration and ordered compressed layers. The configuration ID identifies config JSON only. Docker can display the index or child digest with its containerd store and the configuration ID with another image store. A one-platform archive can also have a newly generated top-level export index. Compare the embedded amd64 manifest and blobs with the reviewed identities.

If Daniel identifies an approved public pull-only registry that already serves the exact artifact, set the nonsecret repository variable KAMOONI_CI_MINIO_IMAGE to the canonical repository reference at either reviewed registry digest in the table. The gate hashes the raw manifest bytes. For an index source, it requires the exact amd64 child. For both source forms, it independently hashes the child, checks the configuration digest, and pulls by the child digest so Docker verifies the referenced blobs. A mutable tag, config ID, version match, missing or altered manifest, and unsuccessful pull all block recovery. This workflow does not publish images or use registry logins.

The hosted recovery track uses native Linux amd64 and public digest-pinned MongoDB, NGINX, Node and Bun image references, and a checksum-verified MinIO Client. Its Linux adapter changes the relay address in a temporary harness copy to a private Docker bridge gateway. Published fixture ports remain loopback-only. The complete application image switching still runs on an internal network. Hosted execution of the Linux adapter and both amd64 application builds remains to be verified.

## Smallest staging-platform qualification alternative

If hosted recovery remains blocked, Daniel can separately authorize an independently witnessed rehearsal on a disposable native Linux amd64 VM with a fresh local Docker daemon and no connectivity to live environments.

1. Export only the cached Linux amd64 MinIO image. Record the archive SHA-256 through a separate trusted channel. The local streamed export was verified against the exact amd64 manifest, config and all nine compressed layer digests and sizes.
2. Transfer the image archive directly to the disposable VM with secure custody. Recheck the archive checksum and the embedded platform manifest, config and layer descriptors before import. Verify the imported platform manifest in a manifest-aware image store. Retain the archive hash and immutable image identities as evidence. A config ID or version string alone cannot qualify the artifact.
3. Build both exact pinned applications for Linux amd64 with the reviewed staging role, record build and runtime identities, and run the frozen recovery harness against fresh synthetic volumes. Use the CI Linux relay adapter on a temporary harness copy and point it to the verified imported image with pulling disabled. Exercise full guarded media and least-privilege storage acceptance, encrypted four-volume restoration and signing, then the rollback → combined → rollback → combined sequence. Record that evidence separately from hosted CI. This rehearsal qualifies the staging platform with synthetic data. Current staging data compatibility and live migration approval remain separate.

This alternative uses the existing local bytes without making the image public or providing registry credentials. Hosted recovery stays BLOCKED until the exact image can be verified and rehearsed on the hosted runner.
