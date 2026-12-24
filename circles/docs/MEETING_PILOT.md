# Staging video pilot

The pilot is off by default. It runs one gateway and one LiveKit server on the
staging VM. There is no shared session state between gateways. Do not scale
either service horizontally. Check available disk, RAM, CPU and bandwidth
before the first trial and monitor them during a small call.

## What goes where

* The target app branch contains Repository, the persistent meeting view,
  the private event and account handlers and `scripts/livekit-local/Dockerfile`.
* The staging infrastructure checkout supplies Compose, Nginx, the media
  configuration and the deployment script. Review and land these changes on
  `infra/kamooni-staging` before using the existing deploy procedure. Keep that
  checkout on its required branch. Use a reviewed, exact target app SHA.
* Users open `https://staging.kamooni.org/meet/new` or follow an event link
  under `/meet/<occurrence-or-event-id>`. HTTPS and WSS go through the existing
  certificate and Nginx on 443. No new DNS name is required. Nginx blocks
  `/dev/meeting`. The bridge calls Next on `circles:3000` with its separate
  credential and rechecks the event on connection and throughout the call.
* Keep gateway 8080 and LiveKit 7880 private. Verify the staging VM's floating
  IP matches `rtc.node_ip` and that the port mappings survive Cleura NAT.
  Allow TCP 7881 and UDP 7882 through the staging security group and host
  firewall for the approved test clients. Do not change production rules.
  There is no TURN relay yet. Restricted networks may fail to connect.

## Conditions for resuming the pilot

The restricted migration is meetings-disabled. Use a separately reviewed and authorized deployment path with a compatible app SHA and preserve the restricted storage and recovery gates. The pilot overlay is `docker-compose.staging-meetings.yml`. Its NGINX locations are in `nginx/meetings.staging.locations.conf`. Apply those locations and the documented rate zone only in the pilot configuration. Preserve guarded media delivery and a private gateway and signalling endpoint.

Validate the full pilot configuration, including the extra `pilot_errors` checks and `pilot_check_inputs` in `scripts/staging-meeting-guards.sh`. Keep credentials independent. Under the same maintenance lock, use `pilot_require_idle` immediately before stopping a running gateway. Unknown state or active calls must abort. A successful idle check drains new hosts temporarily. Stop RTC and gateway together, and verify both are healthy before reopening ingress. A failed pilot start must close ingress and stop both services.

## Activation after separate deployment approval

1. Follow the normal staging deployment guide. Preserve the existing
   staging-only environment, authentication, Repository settings, data volumes
   and Mailpit. Keep outbound delivery disabled. The UI defaults to video when
   no public Mapbox key is configured.
2. Generate two independent random 32-byte values encoded as lowercase hex
   on the server. Keep them out of source, logs, terminal arguments and build
   contexts. Store the first in `KAMOONI_MEETING_BRIDGE` in the protected
   `.env.staging`. Set `KAMOONI_MEETINGS_ENABLED=true`. Put only the line
   `kamooni-stage: <second value>` in the infrastructure checkout's
   `circles/meeting.keys`, a regular file owned by UID 1000 with mode 0600.
   The gateway and media server mount the file read-only. Next only receives
   the bridge credential.
3. Use the separately reviewed pilot deployment procedure. It checks the rendered environment and image inputs, builds
   before stopping anything and refuses a busy gateway. An idle gateway
   temporarily stops accepting new hosts during the deployment. Readiness
   checks both LiveKit and the private Next identity handler. Verify
   `/api/version` returns the exact target SHA, then test Repository and Events.
4. With synthetic profiles, create a public event within its join window,
   check the event link in Mailpit and verify a second device receives actual
   media over the public network. Check anonymous viewing, guest restrictions,
   private events, time limits, separate rooms, navigation and leaving.
   Repeat across networks and confirm both UDP and TCP reachability.
   Local loopback tests cannot verify these network paths.

## Stopping the pilot

Wait for calls to finish. Use the authorized pilot procedure to disable the flag, remove the bridge and stop both optional services. Remove the pilot firewall exceptions.
Keep existing database and storage volumes. Use the recorded previous SHA
and normal staging recovery procedure if the app also needs a rollback.
Do not delete event data to turn the pilot off.
