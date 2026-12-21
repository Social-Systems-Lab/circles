// Run from the app checkout after building kamooni-meeting-gateway:local-check.
// Pass nginx/nginx.conf --production, or nginx/nginx.staging.conf for the staging variant.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const production = process.argv.includes("--production");
const gatewayHost = production ? "kamooni.org" : "staging.kamooni.org";
const proxy = readFileSync(process.argv[2], "utf8");
assert(proxy.includes("location ^~ /meet-api/"));
const network = "kamooni-probe-" + randomUUID();
const dir = mkdtempSync(join(tmpdir(), network));
const image = "kamooni-meeting-gateway:local-check";
const secret = () => randomBytes(32).toString("hex");
const env = {
    ...process.env,
    KAMOONI_MEETINGS_ENABLED: "true",
    KAMOONI_MEETING_BRIDGE: secret(),
    KAMOONI_MEETING_TARGET: production ? "production" : "",
    LIVEKIT_KEYS: (production ? "LK" + secret().slice(0, 24) : "kamooni-stage") + ": " + secret(),
};
const run = (cmd, ...args) =>
    execFileSync(cmd, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const docker = (...args) => run("docker", ...args);
const owned = [];
const start = (alias, ...args) => {
    const id = docker("run", "--pull=never", "-d", "--rm", "--network", network, "--network-alias", alias, ...args);
    assert.match(id, /^[0-9a-f]{64}$/);
    owned.push(id);
    return id;
};
const eventId = "a".repeat(24) + "_1785000000000";
let browser;
let created = false;
try {
    run(
        process.env.OPENSSL || "openssl",
        "req",
        "-x509",
        "-nodes",
        "-newkey",
        "rsa:2048",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-keyout",
        join(dir, "privkey.pem"),
        "-out",
        join(dir, "fullchain.pem"),
    );
    // Only the disposable proxy substitutes the host and Origin, so the browser
    // connects exclusively to loopback, without DNS or a real staging cookie.
    writeFileSync(
        join(dir, "nginx.conf"),
        proxy.replace(
            "proxy_set_header Host $host;",
            "proxy_set_header Host " + gatewayHost + ";\n            proxy_set_header Origin https://" + gatewayHost + ";",
        ),
    );
    docker("network", "create", network);
    created = true;
    start(
        "meeting-rtc",
        "--read-only",
        "-e",
        "LIVEKIT_KEYS",
        "-p",
        "127.0.0.1:7931:7931/tcp",
        "livekit/livekit-server:v1.14.1",
        "--config-body",
        "port: 7880\nrtc:\n  node_ip: 127.0.0.1\n  use_external_ip: false\n  tcp_port: 7931\n  force_tcp: true\n  stun_servers: ['127.0.0.1:7932']\nlogging:\n  level: error\n",
    );
    // Mock only the two trusted Next handlers. Never supply a real account.
    start(
        "circles",
        "--network-alias",
        "minio",
        "-e",
        "KAMOONI_MEETING_BRIDGE",
        image,
        "node",
        "-e",
        `
        require("node:http").createServer((req, res) => {
            if (req.url === "/") {
                res.setHeader("Content-Type","text/html");
                return res.end('<script src="/meet-api/meeting.js"></script>');
            }
            if (req.method !== "POST" || req.headers["x-meeting-bridge"] !== process.env.KAMOONI_MEETING_BRIDGE)
                return res.writeHead(403).end();
            const guest = req.headers.cookie !== "probe=host";
            if (req.url === "/dev/meeting/identity")
                return res.end(JSON.stringify(guest ? {guest} : {subject:"synthetic",profile:{name:"Pilot"}}));
            if (req.url !== "/dev/meeting/event" || req.headers["x-meeting-event"] !== "${eventId}")
                return res.writeHead(404).end();
            res.end(JSON.stringify({guest, allowed:true, isPublic:true, guestsAllowed:true, ends:Date.now()+60000}));
        }).listen(3000);
`,
    );
    const keys = join(dir, "meeting.keys");
    writeFileSync(keys, env.LIVEKIT_KEYS, { mode: 0o600 });
    const gateway = start(
        "meeting-gateway",
        "--read-only",
        "--cap-drop=ALL",
        "-e",
        "KAMOONI_MEETINGS_ENABLED",
        "-e",
        "KAMOONI_MEETING_TARGET",
        "-e",
        "KAMOONI_MEETING_BRIDGE",
        "-v",
        keys + ":/run/secrets/meeting.keys:ro",
        image,
    );
    const check = (path) =>
        docker(
            "exec",
            gateway,
            "node",
            "-e",
            "fetch('http://127.0.0.1:8080/" + path + "').then(r=>console.log(r.status))",
        );
    for (let i = 0; i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        try {
            if (check("ready") === "204") break;
        } catch {}
        if (i === 29) throw Error("Gateway not ready");
    }
    console.log("Gateway readiness OK");
    const tls = "/etc/letsencrypt/live/" + gatewayHost + "/";
    const nginx = start(
        "nginx",
        "-p",
        "127.0.0.1::443",
        "-v",
        join(dir, "nginx.conf") + ":/etc/nginx/nginx.conf:ro",
        "-v",
        join(dir, "privkey.pem") + ":" + tls + "privkey.pem:ro",
        "-v",
        join(dir, "fullchain.pem") + ":" + tls + "fullchain.pem:ro",
        "nginx:latest",
    );
    const port = docker("port", nginx, "443/tcp").match(/^127\.0\.0\.1:(\d+)$/)[1];
    const url = "https://127.0.0.1:" + port;
    browser = await chromium.launch({
        channel: "chrome",
        args: ["--use-fake-device-for-media-stream", "--mute-audio"],
    });
    const page = async (host) => {
        const p = await browser.newPage({ ignoreHTTPSErrors: true, permissions: host ? ["camera", "microphone"] : [] });
        if (host) await p.context().addCookies([{ url, name: "probe", value: "host" }]);
        await expectReady(p);
        await p.waitForFunction(() => !!window.KamooniCall);
        return p;
    };
    async function expectReady(p) {
        for (let i = 0; i < 20; i++) {
            const response = await p.goto(url).catch(() => null);
            if (response?.ok()) return;
            await p.waitForTimeout(500);
        }
        throw Error("NGINX failed to serve the test page");
    }
    const host = await page(true);
    const viewer = await page(false);
    const status = (path, id, method = "GET") =>
        viewer.evaluate(
            async ([path, id, method]) =>
                (await fetch(path, { method, headers: id ? { "X-Meeting-Event": id } : {} })).status,
            [path, id, method],
        );
    assert.equal(await status("/dev/meeting/identity"), 404);
    assert.equal(await status("/meet-api/idle"), 404);
    assert.equal(await status("/meet-api/status"), 404);
    assert.equal(await status("/meet-api/status", "b".repeat(24)), 404);
    assert.equal(await status("/meet-api/preview-host", eventId, "POST"), 403);
    console.log("Private endpoints, unknown events and guest hosting blocked");
    const enter = (p, role) =>
        p.evaluate(
            async ({ eventId, role }) => {
                const api = window.KamooniCall;
                const proof = role === "host" ? (await api.post("preview-host", null, { eventId })).proof : undefined;
                const ticket = await api.post(role, null, { eventId, proof });
                window.room = api.prepareRoom(
                    () => {},
                    () => {},
                );
                await api.connect(window.room, ticket.id);
                if (role === "host") await window.room.localParticipant.enableCameraAndMicrophone();
            },
            { eventId, role },
        );
    await enter(host, "host");
    console.log("Host connected");
    assert.equal(check("idle"), "409");
    await enter(viewer, "watch");
    await viewer.waitForFunction(() => {
        const peer = [...window.room.remoteParticipants.values()][0];
        return (
            peer?.name === "Pilot" && [...peer.trackPublications.values()].filter((p) => p.isSubscribed).length === 2
        );
    });
    await viewer.waitForFunction(async () => {
        const peer = [...window.room.remoteParticipants.values()][0];
        const tracks = [...peer.trackPublications.values()].map((p) => p.track);
        const kinds = new Set();
        for (const track of tracks) {
            const stats = await track.receiver.getStats();
            stats.forEach((s) => {
                if (s.type === "inbound-rtp" && s.bytesReceived > 0) kinds.add(s.kind);
            });
        }
        return kinds.has("audio") && kinds.has("video");
    });
    assert.equal(await host.evaluate(() => window.room.remoteParticipants.size), 0);
    assert.equal(await viewer.evaluate(() => window.room.localParticipant.permissions.canPublish), false);
    console.log("HTTPS, WebSocket, synthetic audio/video, hidden observer and busy guard OK");
    await viewer.evaluate(() => window.room.disconnect());
    await host.evaluate(() => window.room.disconnect());
    assert.equal(check("idle"), "204");
    console.log("Empty gateway drained");
} finally {
    await browser?.close();
    for (const id of owned.reverse()) {
        try {
            docker("rm", "-f", id);
        } catch {}
    }
    if (created) docker("network", "rm", network);
    rmSync(dir, { recursive: true, force: true });
}
