# Event video meetings on kamooni.org

The application is **off by default** for meetings. A merge alone does not activate this service.
Public links use `/meet/<event-or-occurrence-id>` and the planning shortcut `/meet/new`.
NGINX sends `/meet-api/` to one private gateway and blocks `/dev/meeting`. Next checks the
event, session, guest policy and time window. A link contains no room credentials.
The gateway keeps live call state in memory. Run exactly one instance.

## Event invitations and in-call tools

- **Copy invite link** opens the RSVP and calendar actions for the selected date. Signing in preserves the destination. **Copy video link** opens the lobby. A link never overrides event visibility, circle access or guest permissions. Email guests use their personal invitation to respond.
- The room opens 15 minutes before the start. The scheduled end is for the calendar only. An authorized member can start a new session later while the event remains open. The host leaving ends the current session. Cancellation and access checks still run during the call.
- Participants can share a tab, window or display on browsers with display capture. Tab audio depends on the browser and the selection in the picker. Anonymous viewers can only watch.
- Hosts use **More** to start recording or English transcription after asking participants for permission. Everyone sees a notice. Recording captures published call audio and shared screens, falling back to the cameras. Keep the tab visible and stop before closing to download the local file. Long recordings use browser memory.
- Transcription runs in a worker on the host device. On first use it loads a pinned Whisper Tiny model from Hugging Face and the WebAssembly runtime from the gateway. The host sees a rolling caption and downloads a timestamped text file when stopping. It needs a modern browser, enough memory and access to the model files. Silence produces no transcript. No recordings or transcripts are stored on Kamooni.
- Rebuild the app, gateway and cron images together. The cron service calls the authenticated meeting reminder route every minute. Timed video and hybrid meetings are eligible in the last ten minutes before start. Verified organizers and attendees, plus confirmed email guests with an unchanged approved link, get a reminder. A response for one date overrides a series RSVP. The MongoDB meetingReminders collection holds only a hashed delivery key and an expiry. A provider failure returns HTTP 502 and the claim is retained to avoid duplicate email after ambiguous timeouts.
- In the isolated SiteTest setup, run the existing profile checks with `--events` for creation and mobile RSVP or `--experience` for Mailpit delivery, media, transcription startup, overtime and cancellation. The latter allows public model downloads and uses synthetic participants. Set `MEETING_TEST_SPEECH` to an absolute path to the whisper.cpp JFK WAV test fixture to also check recognition and the downloaded transcript.

## Verify a candidate without production access

Use a clean checkout in `circles` with Docker, Node 22, Chrome and OpenSSL. Install the
locked dependencies in `scripts/livekit-local` with npm ci. Have the images
`livekit/livekit-server:v1.14.1`, `nginx:latest` and `mongo:7.0` available locally.

```sh
bash scripts/check-production-staging-isolation.sh
docker build -t kamooni-meeting-gateway:local-check scripts/livekit-local
node scripts/livekit-local/verify-gateway.mjs nginx/nginx.conf --production
docker build --build-arg KAMOONI_DEPLOYMENT_ROLE=production -t kamooni-meetings-app:local-candidate .
node scripts/livekit-local/verify-production.mjs
```

The first probe uses local NGINX, Chrome with synthetic media, LiveKit
on loopback TCP 7931 and stubbed application handlers. The second runs the production app
with disposable MongoDB on an internal network and exercises the real handlers with synthetic
events. Neither test requires existing accounts or credentials.

## Supervised activation

Treat this infrastructure change as high risk under [OPS01](OPS01_PRODUCTION_RELEASES.md).
Require review, staging evidence, approved main SHA and successful release checks, a maintenance
and recovery plan, a fresh consistent backup and a verified isolated restore. Follow the
[paused onboarding procedure](PRODUCTION_ONBOARDING_ACTIVATION.md#deploy-while-routing-is-paused)
including its lock, operator, drain, canaries and separate reactivation approval. The gateway
steps below supplement that procedure. Never start the app directly with Compose.

1. Before interrupting traffic, verify private connectivity from the app host to
   `meeting-rtc` on TCP 7880 (see the private address mapping in the gateway Compose file).
   Confirm the LiveKit key, public media paths and TURN TLS certificate are current.
   The gateway joins the existing `circles_webnet` bridge with no published ports.
2. On the app host provision `/etc/kamooni/meeting-secrets` as root, mode 0700,
   outside the checkout. Use a protected channel. Do not print keys, expanded Compose
   configuration or container environments. Preserve recovery copies separately.
   - `rtc.env` is root-owned, mode 0600. Set only `KAMOONI_RTC_PRIVATE_IP` to the verified
     private IPv4 address of the production LiveKit host. Compose uses it for the gateway host mapping.
   - `meeting.keys` is a read-only mount for the gateway (UID 1000, mode 0600).
     Copy the existing dedicated production LiveKit key file, one line with the key ID,
     a colon, one space and its secret. Never put this in the web app or its env file.
   - `bridge.env` is root-owned, mode 0600. Include only `KAMOONI_MEETINGS_ENABLED=true`,
     `KAMOONI_MEETING_TARGET=production` and `KAMOONI_MEETING_BRIDGE` set to a separate
     cryptographically random 32-byte value as 64 lowercase hex digits. Only Next and
     the gateway consume this file. Keep these files unchanged throughout the release.
     Production requires HTTPS origin `https://kamooni.org` and Postmark.
3. In the approved candidate checkout on the app host, use Bash in the app directory
   with the full approved SHA from the release procedure. Build before the cutover.
   Check the gateway is idle before replacing any existing service (see below).
   Bring up the gateway before the supervised app switch. Readiness requires the new app.

```bash
export GIT_SHA="${APPROVED_FULL_SHA:?approved main SHA required}"
[[ "$GIT_SHA" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$GIT_SHA" && -z "$(git status --porcelain)" ]] || exit 1
gateway=(docker compose --env-file /etc/kamooni/meeting-secrets/rtc.env -f docker-compose.production-meetings.yml)
"${gateway[@]}" build meeting-gateway
"${gateway[@]}" up -d --no-build --pull never meeting-gateway
```

4. Verify the approved SHA at `/api/version`, healthy gateway via `"${gateway[@]}" ps`,
   login and event planning. Check denial for private events as a guest. Use designated
   test accounts for a call between two networks including audio, video, hidden viewing,
   return to the event, leave and a TURN-only check. Complete the supervised signup checks.

## Subsequent maintenance and rollback

Before stopping NGINX, Next or the gateway, use the same gateway array with the serving
version. This guard is manual. A 409 means a meeting is busy. Any failure means **stop
the change**. A 204 blocks new tickets for two minutes. Stop the idle gateway immediately
within that window, then start the approved version as above when ready.

```bash
"${gateway[@]}" exec -T meeting-gateway node -e "fetch('http://127.0.0.1:8080/idle').then(r=>process.exit(r.status===204?0:1))" &&
  "${gateway[@]}" stop meeting-gateway
```

If validation fails, keep signup routing paused. To disable meetings, stop the idle gateway,
move `bridge.env` out of the configured path into protected storage and recreate Next through
the approved recovery procedure. Restore the prior compatible app and proxy if required.
Confirm the public version, disabled meeting entry points, login and signup health before
reactivation. Do not remove persistent volumes or rotate LiveKit keys as a rollback step.
