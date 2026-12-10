# OPS01 isolated functional recovery

This launcher extends the retained November 29 targeted restore to test the restored application. It reuses the authenticated CMS transfer, path-checked extraction and component verifier from the three original local launchers. The controller checks their exact SHA-256 hashes before use. Keep those files and the historical evidence unchanged. A changed copy calls for review of the adapter before it can run.

This is separate recovery tooling. It does not change the approved production candidate or the supervised deployment procedure.

## Before a live rehearsal

- Obtain separate authorization for the production read-only probe and encrypted backup transfer, the disposable recovery resources, use of the restored account, and teardown. Approval of synthetic tests covers synthetic data only.
- Select the newest eligible backup shortly before transfer, with enough time for the supervised release. The probe uses the existing OPS01 verifier's 28-hour capture-start rule. Recheck the eligible ID at sensitive cutover. A newer eligible snapshot may affect the release window while the rehearsal receipt still describes the snapshot actually restored.
- Use a dedicated OpenStack VM with an encrypted boot/data volume, no floating IP, and an approved management path such as an existing restricted bastion. Use Nova-created ports and the existing restricted network and security group. The launcher manages no shared networking. Mark the disposable server and each encrypted volume with the OpenStack property `ops01_snapshot` set to the full snapshot ID. Record the exact server, volume and port UUIDs. The guest hostname must match its approved recovery name and its DMI UUID must match the server ID.
- Pin both SSH host keys out of band in a private SSH configuration. The recovery VM needs root through the approved SSH user, Ubuntu/Linux with systemd, Python 3.11 or newer, Docker, OpenSSL, GNU archive tools, curl, and iproute2. The default Docker and containerd units must be inactive and the default Docker socket absent. The launcher starts its own daemon in a systemd private network namespace.
- Generate a new transport receiver certificate on the approved recovery VM with `init-receiver.sh` and record its directory and public fingerprint in the private plan. It creates only the transport key in `/run`. Preserve every restored identity key and the original server DID.
- Stage a root-owned mode-`0600` Docker image bundle at `/var/tmp/kamooni-recovery-images-<first 16 snapshot hex characters>.tar` on the encrypted guest. Build/pin it before exposing restored data. Include MongoDB and MinIO from the backup runtime record, the recorded app SHA's runtime image, and the browser image built using `Dockerfile.browser`. Record the bundle SHA-256 and the four actual Docker image IDs. Images and dependencies can be transferred through the approved management path. Application and browser execution require no image pulls.
- Select an operator-controlled fully provisioned account with its existing password and DID, an accessible chat containing a known message, and an existing private attachment it can read. Prefer a small object, and pick a message visible at its deep link. The password is entered at a hidden terminal prompt and passed through encrypted SSH stdin to the isolated browser.
- Record the reviewed historical missing-credential set as a SHA-256 over its sorted DIDs, one lowercase DID per line with a final newline. Only the digest belongs in the private plan. A count alone cannot establish that a missing directory was historical. The launcher stops for an unexplained gap and preserves the documented original server signing-pair limitation.

The approved cross-host access, private fixture, exact missing-DID inventory, and image and recovery-resource pins are live prerequisites.

## Private plan and execution

Use `scripts/ops01-recovery/plan.example.json` as a field reference. Its values are wholly synthetic. Keep the actual plan, SSH configuration, fingerprint observations, and receipt in a private directory outside Git, with mode `0600` files. The plan includes the approved snapshot ID and pre-cutover fingerprint. The database and MinIO credential material is read only inside the encrypted guest.

Local plan validation invokes Bash syntax and Python compile checks without running SSH or OpenStack:

```bash
python3 -B /path/to/circles/scripts/ops01-recovery/launch.py validate --plan "$OPS01_PLAN" --ssh-config "$OPS01_SSH_CONFIG" --retained "$HOME/kamooni-recovery-20261129"
```

After the live approvals, the controller's `run` action takes the same arguments plus `--probe` pointing at the protected pre-cutover observation and `--receipt` pointing at a new file. It verifies the cloud project, server/run ownership, ports and encrypted volumes before the transfer. It times transfer through functional verification and private runtime shutdown. MongoDB and MinIO validation, DID archive comparison and recovery configuration checks must pass before app startup. MongoDB, MinIO, the app and the headless browser share an inspected loopback-only namespace. The app mounts both DID volumes read-only, receives a generated local JWT secret, and starts with signup and vector integrations disabled. The browser verifies a signed session for the expected DID, the restored chat message, and private attachment access for the same URL with and without authentication. The app receives no archived integration secrets and the private runtime starts no cron, workers, or webhook services.

After the restore attempt, the controller removes the approved disposable server and any surviving approved encrypted volumes. It verifies absence of the exact server, volume and management port IDs. It writes the OPS01 receipt only after functional checks, private runtime shutdown, and cloud resource removal succeed. If cleanup is interrupted, the separately confirmed `teardown` action revalidates ownership and checks removal. It leaves the approved shared network, bastion and security group alone.

If a separately approved rehearsal needs temporary networking, the operator who provisions it owns its cleanup. Before provisioning, record the owner, the OpenStack project, and the planned temporary and shared resources. Record the exact UUIDs of temporary networks, subnets, routers, security groups, and any dedicated ports or reserved addresses as they are created.

After launcher teardown, the owner releases dedicated addresses, detaches temporary router interfaces, clears temporary gateways, and removes any remaining dedicated ports. The owner then deletes the temporary routers, subnets, networks, and security groups. Leave shared resources intact. Confirm the OpenStack project and check every recorded transient UUID against successful resource listings in that project. Record the verification time in the private closeout. A failed query or remaining UUID keeps closeout open. Hold the receipt for release use until this separate cleanup is verified.

## Read-only fingerprint review

`production-fingerprint.sh` is a separate review deliverable. It validates the local production Docker daemon, holds a shared lock opened read-only, confirms the expected public and container SHA, and calls the unchanged OPS01 storage and Restic verifiers. The tool pins the three original helper files from `5cda2450a763b2d3c4a53dc8371010c656ea6b63` by checksum. When separately approved, stage a protected review bundle with the probe under `scripts/ops01-recovery/` and the three original helpers at their existing paths. This needs no production checkout advance. Record only the sanitized JSON before copying the snapshot, then repeat after the separately authorized cutover with the newly serving SHA. The controller's `compare` action takes `--plan`, `--probe`, `--post-probe`, and `--serving-sha` and checks both observations. A rotated backup ID after cutover is acceptable if the recovery fingerprint is unchanged. The receipt keeps the restored snapshot's ID.

## Synthetic validation

The GitHub-hosted OPS01 workflow builds the browser driver from source and uses an isolated synthetic login, chat message and attachment. It proves a synthetic network destination works from a routed container and is unreachable from the loopback-only namespace. The workflow accepts no backup input, mounts no production data and uploads no artifacts. Local tests cover plan validation, retained-script adapters, isolation guards, identity mounts, fingerprint matching, teardown ownership and receipt permissions.
