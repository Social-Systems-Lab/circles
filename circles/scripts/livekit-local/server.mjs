import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { SignalResponse } from "@livekit/protocol";
import { WebSocket, WebSocketServer } from "ws";

const deployed = process.argv.includes("--gateway");
const production = deployed && process.env.KAMOONI_MEETING_TARGET === "production";
if (deployed && process.env.KAMOONI_MEETING_TARGET && !production) throw Error("Invalid meeting target");
const gatewayHost = production ? "kamooni.org" : "staging.kamooni.org";
const globe = process.argv.includes("--globe");
const inApp = process.argv.includes("--app");
const siteTest = process.argv.includes("--site-test");
const site = deployed || siteTest || process.argv.includes("--site");
const port = deployed ? 8080 : siteTest ? 3214 : site ? 3213 : inApp ? 3212 : globe ? 3211 : 3210;
const address = deployed ? gatewayHost : (site ? "localhost:" : "127.0.0.1:") + port;
const origin = (deployed ? "https://" : "http://") + address;
const appOrigin = deployed ? "http://circles:3000" : origin;
const livekit = deployed ? "meeting-rtc:7880" : siteTest
    ? "127.0.0.1:7920"
    : site
      ? "127.0.0.1:7910"
      : inApp
        ? "127.0.0.1:7900"
        : globe
          ? "127.0.0.1:7890"
          : "127.0.0.1:7880";
// Fail closed if a gateway is accidentally given the other deployment's key.
const keyPattern = production ? /^(LK[a-f0-9]{24}): ([a-f0-9]{64})$/ : /^(kamooni-stage): ([a-f0-9]{64})$/;
const credentials = deployed ? (await readFile("/run/secrets/meeting.keys", "utf8")).trim().match(keyPattern) : null;
const apiKey = deployed ? credentials?.[1] : "demo";
const secret = deployed ? credentials?.[2] : process.env.KAMOONI_MEETING_SECRET;
if (deployed && (process.env.KAMOONI_MEETINGS_ENABLED !== "true" || process.argv.length !== 3 ||
    !/^[a-f0-9]{64}$/.test(process.env.KAMOONI_MEETING_BRIDGE ?? "") || process.env.KAMOONI_MEETING_BRIDGE === secret))
    throw Error("Invalid gateway configuration");
if (!secret || secret.length < 32) throw Error("Starta med Meeting.ps1");
delete process.env.KAMOONI_MEETING_SECRET;
const directRoom = deployed ? "health-" + randomUUID() : siteTest
    ? "kamooni-meeting-profiles"
    : site
      ? "kamooni-meeting-site"
      : inApp
        ? "kamooni-map-app"
        : globe
          ? "kamooni-globe"
          : "kamooni-local";
const bridgeKey = deployed ? process.env.KAMOONI_MEETING_BRIDGE : randomUUID();
const admin = new RoomServiceClient("http://" + livekit, apiKey, secret);
await admin.listRooms([directRoom]);
const stopGuard = process.env.KAMOONI_STOP_GUARD;
delete process.env.KAMOONI_STOP_GUARD;

const bundle = await build({
    entryPoints: [inApp || site ? "call.js" : "meeting.jsx"],
    globalName: inApp || site ? "KamooniCall" : undefined,
    bundle: true,
    minify: true,
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
});
const assets = new Map(deployed ? [] : [
    ["/", ["text/html; charset=utf-8", await readFile("index.html")]],
    ["/meeting.js", ["text/javascript", bundle.outputFiles[0].contents]],
    ["/style.css", ["text/css", (await readFile("style.css", "utf8")) + (await readFile("globe.css", "utf8"))]],
    ["/kamooni.png", ["image/png", await readFile("../../public/images/landing/kamooni-wordmark-yellow.png")]],
]);

let nextApp;
const nextSockets = createServer();
if (!deployed && (inApp || site)) {
    process.env.NODE_ENV = "development";
    process.env.KAMOONI_MAP_MEETING = site ? "site" : "1";
    process.env.NEXT_TELEMETRY_DISABLED = "1";
    process.chdir(
        siteTest
            ? "../../../../kamooni-local/livekit/site-test/circles"
            : site
              ? "../../../../kamooni-local/livekit/site/circles"
              : "../..",
    );
    const next = createRequire(process.cwd() + "/package.json")("next");
    if (site) {
        process.loadEnvFile(".env.local");
        const db = new URL(process.env.MONGODB_URI);
        if (
            db.host !== "127.0.0.1:27027" ||
            db.pathname !== (siteTest ? "/circles_stage1a_test_meetings_profiles" : "/circles_stage1a_test_meetings") ||
            process.env.CIRCLES_MONGODB_DATABASE !== db.pathname.slice(1) ||
            process.env.CIRCLES_URL !== origin
        )
            throw Error("Unexpected local site configuration");
        const { configureSiteStorage } = await import("./site-storage.mjs");
        await configureSiteStorage();
        process.env.KAMOONI_MEETING_BRIDGE = bridgeKey;
    }
    nextApp = next({
        dev: true,
        turbopack: true,
        hostname: site ? "localhost" : "127.0.0.1",
        port,
        dir: process.cwd(),
        httpServer: nextSockets,
    });
    await nextApp.prepare();
}

function describe(count) {
    if (count < 5) return "Fewer than 5 anonymous viewers";
    const low = count < 10 ? 5 : count - (count % 10);
    return low + "–" + (low === 5 ? 9 : low + 9) + " anonymous viewers";
}

// Re-read the ordinary Kamooni session before confirmation. A changed account
// or public profile requires a new preview. Never accept names from a client.
async function resolveViewer(req, role, point = false) {
    const response = await fetch(appOrigin + "/dev/meeting/identity", {
        signal: AbortSignal.timeout(10000),
        method: "POST",
        redirect: "error",
        headers: {
            "x-meeting-bridge": bridgeKey,
            "x-meeting-point": point ? "profile" : "none",
            cookie: req.headers.cookie || "",
        },
    });
    if (!response.ok) throw Error("profile");
    const result = await response.json();
    return result.guest ? { profile: { name: "Guest" }, guest: true } : result;
}
function manualPoint(header) {
    if (typeof header !== "string" || header.length > 60) return;
    const [lng, lat, ...rest] = header.split(",").map(Number);
    if (rest.length === 0 && Math.abs(lng) <= 180 && Math.abs(lat) <= 90)
        return { lng: +lng.toFixed(2), lat: +lat.toFixed(2) };
}
// Keep LiveKit credentials and refresh tokens behind the signaling bridge.
// Even hidden subscribers can cause a first-subscription or codec/quality notification.
// The demo always sends one fixed video layer, without dynacast.
const privateSignals = new Set([
    "trackSubscribed",
    "subscribedQualityUpdate",
    "subscribedAudioCodecUpdate",
    "refreshToken",
    "roomUpdate",
]);
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1048576 });

const rooms = new Map();
async function eventAccess(eventId, cookie) {
    const response = await fetch(appOrigin + "/dev/meeting/event", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(60000),
        headers: { "x-meeting-bridge": bridgeKey, "x-meeting-event": eventId, cookie: cookie || "" },
    });
    return response.ok ? response.json() : null;
}

// A fixed sampling interval avoids exposing joins/leaves in the status feed.
setInterval(() => {
    for (const [id, entry] of rooms) {
        entry.sample();
        if (id && !entry.busy() && Date.now() - entry.lastUsed > 120000) rooms.delete(id);
    }
}, 10000);

// Only load the transcription runtime on demand. No meeting media passes through these endpoints.
const speechAssets = new Map([
    ["/transcribe.js", "transcribe.js"],
    ["/speech-input.js", "speech-input.js"],
    ...["transformers.min.js", "ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"]
        .map((file) => ["/" + file, "node_modules/@huggingface/transformers/dist/" + file]),
]);
let drainUntil = 0;
const server = createServer(async (req, res) => {
    if (deployed && req.url === "/idle" && req.socket.remoteAddress === "127.0.0.1") {
        if ([...rooms.values()].some((entry) => entry.busy())) return res.writeHead(409).end();
        // Only a local deployment check can stop accepting tickets before shutdown.
        drainUntil = Date.now() + 120000;
        return res.writeHead(204).end();
    }
    if (deployed && req.url === "/ready" && req.method === "GET" && req.socket.remoteAddress === "127.0.0.1") {
        try {
            await admin.listRooms([directRoom]);
            if (!(await resolveViewer({ headers: {} }, "join")).guest) throw Error("Unexpected bridge identity");
            return res.writeHead(204).end();
        } catch {
            return res.writeHead(503).end();
        }
    }
    if (site) {
        if (req.headers.host !== address) return res.writeHead(403).end();
        if (req.method === "GET" && speechAssets.has(req.url)) {
            res.setHeader("Content-Type", req.url.endsWith(".wasm") ? "application/wasm" : "text/javascript");
            res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
            res.setHeader("Referrer-Policy", "no-referrer");
            createReadStream(new URL(speechAssets.get(req.url), import.meta.url))
                .on("error", () => res.destroy()).pipe(res);
            return;
        }
        // The entire site, including middleware, server actions and sessions, belongs
        // to Next. Only the exact local meeting endpoints terminate here.
        const meetingRequest =
            req.method === "GET"
                ? ["/meeting.js", "/status", "/meeting-invitations"].includes(req.url)
                : req.method === "POST" &&
                  [
                      "/record", "/stop-record", "/transcribe", "/stop-transcribe",
                      "/preview-host",
                      "/share-meeting",
                      "/unshare-meeting",
                      "/preview-join",
                      "/host",
                      "/watch",
                      "/join",
                      "/placement",
                      "/pin",
                      "/unpin",
                      "/check-pin",
                      "/open",
                      "/close",
                  ].includes(req.url);
        if (!meetingRequest) {
            if (deployed) return res.writeHead(404).end();
            if (req.url.split("?")[0] === "/dev/meeting") res.setHeader("Permissions-Policy", "geolocation=()");
            return nextApp.getRequestHandler()(req, res);
        }
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "geolocation=()");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!inApp && !site)
        res.setHeader(
            "Content-Security-Policy",
            "default-src 'self'; connect-src 'self' ws://" +
                address +
                "; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        );
    function json(body, status = 200) {
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    }
    if (req.headers.host !== address || (req.headers.origin && req.headers.origin !== origin)) return json({}, 403);
    if (deployed && req.url === "/meeting.js")
        return res.writeHead(200, { "Content-Type": "text/javascript" }).end(bundle.outputFiles[0].contents);

    if (site && req.url === "/status" && stopGuard && req.headers["x-site-stop"] === stopGuard)
        return json({ active: [...rooms.values()].some((entry) => entry.busy()), checkedAll: true });
    if (site && req.url === "/meeting-invitations") {
        // Only explicit invitations. No room roster, media, coordinates or audience metrics.
        const lists = await Promise.all([...rooms.values()].map((entry) => entry.invitations().catch(() => [])));
        return json(lists.flat());
    }
    const eventId = site ? (req.headers["x-meeting-event"] ?? "") : "";
    if (deployed && !eventId) return json({}, 404);
    let event;
    if (eventId) {
        if (!/^[a-f0-9]{24}(?:_\d{1,15})?$/.test(eventId)) return json({}, 404);
        event = await eventAccess(eventId, req.headers.cookie).catch(() => null);
        if (!event) return json({ error: "Sign in with an account that has access to this event." }, 404);
        if (!event.allowed) {
            if (req.url === "/status") return json({ event, active: false, enabled: false });
            return json({ error: event.reason }, 403);
        }
    }
    if (!rooms.has(eventId)) rooms.set(eventId, createRoom(eventId));
    const entry = rooms.get(eventId);
    entry.lastUsed = Date.now();
    return entry.handle(req, res, json, event).catch(() => json({}, 503));
});

server.on("upgrade", (req, socket, head) => {
    if (nextApp && req.url.startsWith("/_next/") && req.headers.host === address && req.headers.origin === origin) {
        return nextSockets.emit("upgrade", req, socket, head);
    }
    if (!req.url.startsWith("/rtc?") && !req.url.startsWith("/rtc/v1?")) return socket.destroy();
    const url = new URL(req.url, origin);
    const id = url.searchParams.get("access_token");
    const entry = [...rooms.values()].find((r) => r.tickets.has(id));
    const ticket = entry?.tickets.get(id);
    if (
        req.headers.host !== address ||
        req.headers.origin !== origin ||
        !ticket ||
        !["/rtc", "/rtc/v1"].includes(url.pathname)
    )
        return socket.destroy();
    sockets.handleUpgrade(req, socket, head, (client) => {
        if (!entry.tickets.delete(id)) return client.terminate();
        entry.bridge(client, url, ticket, req.headers.cookie).catch(() => client.terminate());
    });
});

function createRoom(eventId) {
    const room = eventId ? directRoom + "-event-" + eventId : directRoom;
    let host;
    let enabled = false;
    let range = describe(0);
    const tickets = new Map();
    const guests = new Set();
    const visible = () => [host, ...guests].filter((p) => p?.active && !p.hidden && p.account?.subject);
    async function invitations() {
        const participants = visible().filter((p) => p.inviting);
        if (!host?.active || !participants.length) return [];
        // Re-evaluate without the publisher's or reader's cookies. Members-only data must never be syndicated.
        const event = eventId ? await eventAccess(eventId) : null;
        if (eventId && (!event?.isPublic || !event.guestsAllowed || !event.allowed)) return [];
        const list = [];
        for (const person of participants) {
            const current = await person.publicIdentity().catch(() => null);
            if (
                person.account.subject !== current?.subject ||
                current?.profile.handle !== person.account.profile.handle
            ) {
                person.inviting = false;
                continue;
            }
            if (host?.active && person.active && person.inviting)
                list.push({
                    handle: current.profile.handle,
                    eventId,
                    enabled,
                    title: event?.title ?? "Map meeting",
                    cover: event?.cover,
                    starts: event?.starts,
                });
        }
        return list;
    }

    function closeViewing() {
        enabled = false;
        range = describe(0);
        for (const [id, ticket] of tickets) if (ticket.hidden) tickets.delete(id);
        for (const guest of guests) if (guest.hidden) guest.close();
    }

    function releaseHost(ticket) {
        if (ticket === host) {
            host = undefined;
            closeViewing();
            tickets.clear();
            for (const guest of guests) guest.close();
        }
    }

    function issue(role, account) {
        const hidden = role === "watch";
        const id = randomUUID();
        const ticket = { identity: randomUUID(), role, hidden, account };
        if (!hidden) ticket.control = randomUUID();
        if (role === "host") host = ticket;
        tickets.set(id, ticket);
        setTimeout(() => {
            if (tickets.delete(id)) releaseHost(ticket);
        }, 30000);
        return { id, control: ticket.control };
    }

    function previewProof(role, account, expires) {
        const mac = createHmac("sha256", bridgeKey)
            .update(JSON.stringify([room, role, account, expires]))
            .digest("hex");
        return expires + "." + mac;
    }
    async function updatePin(person, place) {
        await admin.updateParticipant(room, person.identity, {
            attributes: {
                demoGlobe: place ? "on" : "",
                ...(site ? { meetingPoint: place && place !== true ? JSON.stringify(place) : "" } : {}),
            },
        });
        person.shared = place;
    }

    function sample() {
        range = describe([...guests].filter((g) => g.hidden && g.active).length);
    }
    async function handle(req, res, json, event) {
        if (req.method === "GET") {
            if (inApp) {
                // This process serves a single development route. Never forward Kamooni login cookies.
                delete req.headers.cookie;
                const path = req.url.split("?")[0];
                if (path === "/") return res.writeHead(302, { Location: "/dev/meeting" }).end();
                if (
                    path === "/dev/meeting" ||
                    path.startsWith("/_next/") ||
                    path.startsWith("/images/") ||
                    path === "/icon.svg"
                ) {
                    res.setHeader("X-Frame-Options", "DENY");
                    return nextApp.getRequestHandler()(req, res);
                }
            }
            const asset = (!inApp || req.url === "/meeting.js") && assets.get(req.url);
            if (asset) return res.writeHead(200, { "Content-Type": asset[0] }).end(asset[1]);
            if (req.url === "/status") {
                const self = visible().find((p) => req.headers.authorization === "Bearer " + p.control);
                return json({ active: !!host?.active, enabled, range, event, ...(eventId && { recording: !!host?.recording, transcribing: !!host?.transcribing }), ...(site && { inviting: !!self?.inviting }) });
            }
            return json({}, 404);
        }
        if (req.method !== "POST" || req.headers.origin !== origin) return json({}, 403);
        if (deployed && ["/host", "/watch", "/join"].includes(req.url) && tickets.size >= 64)
            return json({ error: "Too many attempts. Try again shortly." }, 429);
        let account;
        if (site && ["/preview-host", "/preview-join", "/host", "/join"].includes(req.url)) {
            const role = req.url.endsWith("host") ? "host" : "join";
            try {
                account = await resolveViewer(req, role);
            } catch {
                return json({ error: "Could not verify your profile. Check your sign-in." }, 403);
            }
            if (req.url.startsWith("/preview-")) {
                if (eventId && account.guest && role === "host")
                    return json({ error: "Sign in to start the meeting." }, 403);
                return json({
                    profile: account.profile,
                    guest: !!account.guest,
                    proof: previewProof(role, account, Date.now() + 120000),
                });
            }
            const proof = req.headers["x-meeting-preview"];
            const expires = Number(proof?.split(".")[0]);
            if (!(expires > Date.now()) || proof !== previewProof(role, account, expires))
                return json({ error: "Preview your profile again." }, 409);
            if (account.guest) {
                if (eventId && role === "host") return json({}, 403);
                let alias;
                try {
                    alias = decodeURIComponent(req.headers["x-meeting-alias"] || "").trim();
                } catch {
                    return json({}, 400);
                }
                if (alias && !/^[\p{L}\p{M}\p{N} .'-]{1,28}$/u.test(alias))
                    return json({ error: "Choose a short guest name using letters or numbers." }, 400);
                account.profile.name = alias ? alias + " · Guest" : "Guest";
            }
        }
        switch (req.url) {
            case "/share-meeting":
            case "/unshare-meeting": {
                const person = visible().find((p) => req.headers.authorization === "Bearer " + p.control);
                if (!site || !person) return json({}, 403);
                person.inviting = false;
                if (req.url === "/unshare-meeting") return json({});
                const viewer = await resolveViewer(req, person.role).catch(() => null);
                const publicEvent = eventId ? await eventAccess(eventId).catch(() => null) : null;
                if (
                    person.account.subject !== viewer?.subject ||
                    (eventId && (!publicEvent?.isPublic || !publicEvent.guestsAllowed || !publicEvent.allowed))
                )
                    return json({ error: "This meeting cannot be shared publicly." }, 403);
                person.inviting = true;
                return json({});
            }
            case "/host":
                // Give a cold local RTC server time to initialise before the SDK starts its five-second join timer.
                if (siteTest && eventId && !host) await admin.createRoom({ name: room });
                if (Date.now() < drainUntil) return json({}, 503);
                if (host) return json({ error: "This room already has a host." }, 409);
                return json(issue("host", account));
            case "/watch":
                if (!enabled) return json({ error: "Anonymous viewing is disabled." }, 403);
                return json(issue("watch"));
            case "/join":
                if (!host?.active) return json({ error: "Wait for the host." }, 409);
                return json(issue("join", account));
            case "/check-pin":
            case "/placement":
            case "/pin":
            case "/unpin": {
                // Only a connected visible participant can opt in, and only for themselves.
                const person = [host, ...guests].find(
                    (p) => p?.active && !p.hidden && p.control && req.headers.authorization === "Bearer " + p.control,
                );
                if (!person) return json({}, 403);
                if (!site && !["/pin", "/unpin"].includes(req.url)) return json({}, 404);
                try {
                    if (req.url === "/unpin") {
                        person.pinVersion = randomUUID();
                        await updatePin(person, null);
                    } else if (!person.account?.subject) {
                        if (req.url !== "/pin") return json({}, 403);
                        await updatePin(person, true);
                    } else {
                        const version = person.pinVersion;
                        const source = req.headers["x-meeting-point"];
                        const check = req.url === "/check-pin";
                        const profilePoint = check ? person.shared?.source === "profile" : source === "profile";
                        const current = await resolveViewer(
                            req,
                            person.role,
                            profilePoint || req.url === "/placement",
                        ).catch(() => null);
                        if (version !== person.pinVersion) return json({}, 409);
                        const same = current?.subject === person.account.subject;
                        if (check) {
                            if (
                                person.shared &&
                                (!same ||
                                    (profilePoint &&
                                        (current.point?.lng !== person.shared.lng ||
                                            current.point?.lat !== person.shared.lat)))
                            )
                                await updatePin(person, null);
                        } else {
                            if (!same) return json({ error: "Your account changed. Leave and rejoin." }, 403);
                            if (req.url === "/placement") return json({ available: !!current.point });
                            const point = profilePoint ? current.point : manualPoint(source);
                            if (!point) return json({ error: "Choose a point on the meeting map." }, 400);
                            person.pinVersion = randomUUID();
                            await updatePin(person, { ...point, source: profilePoint ? "profile" : "meeting" });
                        }
                    }
                    return json({});
                } catch {
                    return json({ error: "Could not update the map. Try again." }, 502);
                }
            }
            case "/record":
            case "/stop-record":
            case "/transcribe":
            case "/stop-transcribe": {
                const owner = host;
                if (!eventId || !owner?.active || req.headers.authorization !== "Bearer " + owner.control)
                    return json({}, 403);
                const key = req.url.endsWith("record") ? "recording" : "transcribing";
                const active = !req.url.startsWith("/stop-");
                await admin.updateParticipant(room, owner.identity, { attributes: { [key]: active ? "on" : "" } });
                owner[key] = active;
                return json({});
            }
            case "/open":
            case "/close":
                if (!host?.active || req.headers.authorization !== "Bearer " + host.control) return json({}, 403);
                if (req.url === "/open") enabled = true;
                else closeViewing();
                return json({ enabled });
            default:
                return json({}, 404);
        }
    }
    async function bridge(client, url, ticket, cookie) {
        let nextCheck;
        const { identity, role, hidden } = ticket;
        let upstream;
        let finished = false;
        function close() {
            if (finished) return;
            finished = true;
            ticket.active = false;
            ticket.inviting = false;
            clearTimeout(nextCheck);
            guests.delete(ticket);
            releaseHost(ticket);
            admin.removeParticipant(room, identity).catch(() => {});
            client.close();
            upstream?.close();
        }
        client.on("error", close).on("close", close);
        ticket.close = close;
        if (ticket.account?.subject) ticket.publicIdentity = () => resolveViewer({ headers: { cookie } }, role);
        if (ticket !== host) guests.add(ticket);
        // Check for account changes between the HTTP ticket and socket upgrade.
        // Hidden viewers never resolve a profile.
        if (deployed && !hidden) {
            const viewer = await resolveViewer({ headers: { cookie } }, role).catch(() => null);
            if (!viewer || viewer.subject !== ticket.account?.subject ||
                !!viewer.guest !== !!ticket.account?.guest || finished) return close();
        }

        if (eventId) {
            // Check the actual socket session as well as the HTTP ticket. Never
            // send cookies, event titles or viewer information to LiveKit.
            const check = async () => {
                const event = await eventAccess(eventId, cookie).catch(() => null);
                if (finished) return;
                if (!event?.allowed) return close();
                if (event.guest && role === "host") return close();
                if (!event.isPublic || !event.guestsAllowed) ticket.inviting = false;
                nextCheck = setTimeout(check, 12000);
            };
            await check();
            if (finished || (role !== "host" && !host?.active)) return close();
        }
        const profile = ticket.account?.profile;
        const token = new AccessToken(apiKey, secret, {
            identity,
            ttl: 60,
            name: hidden ? undefined : (profile?.name ?? (role === "host" ? "Alex" : "Kim")),
            attributes:
                !hidden && site
                    ? {
                          meetingRole: role,
                          ...(profile?.handle ? { profileHandle: profile.handle } : {}),
                          ...(profile?.picture ? { profilePicture: profile.picture } : {}),
                      }
                    : undefined,
        });
        token.addGrant({
            room,
            roomJoin: true,
            hidden,
            canSubscribe: true,
            canPublish: !hidden,
            canPublishData: false,
            canUpdateOwnMetadata: false,
            canPublishSources: hidden ? undefined : [
                TrackSource.CAMERA, TrackSource.MICROPHONE,
                ...(eventId ? [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] : []),
            ],
        });
        url.searchParams.set("access_token", await token.toJwt());
        if (finished) return;
        upstream = new WebSocket("ws://" + livekit + url.pathname + url.search);
        upstream.on("error", close).on("close", close);
        client.on("message", (data) => {
            if (upstream.readyState === WebSocket.OPEN) upstream.send(data);
        });
        upstream.on("message", (data) => {
            if (finished) return;
            try {
                const signal = SignalResponse.fromBinary(data);
                const { message } = signal;
                if (privateSignals.has(message.case)) return;
                if (message.case === "join") {
                    // Room totals can lag and the timing of room updates is itself observable.
                    // This fixed room renders visible profiles from the participant map only.
                    message.value.room.numParticipants = 0;
                    message.value.room.numPublishers = 0;
                    if (!deployed) message.value.iceServers = [];
                    ticket.active = true;
                    if (ticket === host) enabled = true;
                    data = signal.toBinary();
                }
                client.send(data);
            } catch {
                close();
            }
        });
    }

    return {
        handle,
        sample,
        invitations,
        busy: () => Boolean(host || tickets.size || guests.size),
        tickets,
        bridge,
        eventId,
    };
}
server.listen(port, deployed ? "0.0.0.0" : "127.0.0.1", () => console.log(origin));
