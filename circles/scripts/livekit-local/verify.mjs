import assert from "node:assert/strict";
import { chromium } from "playwright";
import { SignalResponse } from "@livekit/protocol";
import { build } from "esbuild";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const profiles = process.argv.includes("--profiles");
const testSite = profiles || process.argv.includes("--site-test");
const site = testSite || process.argv.includes("--site");
const app = site || process.argv.includes("--app");
const url = testSite
    ? "http://localhost:3214/"
    : site
      ? "http://localhost:3213/"
      : app
        ? "http://127.0.0.1:3212/"
        : "http://127.0.0.1:3211/";
const below = "Fewer than 5 anonymous viewers";
const status = async () => (await fetch(url + "status")).json();
assert.equal((await status()).active, false, "Use an empty demo room");
// Chrome's default short beeps don't reliably cross LiveKit's speaking threshold.
const sound = join(tmpdir(), "kamooni-mic-" + process.pid + ".wav");
const wav = Buffer.alloc(44 + 96000);
wav.write("RIFF");
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(48000, 24);
wav.writeUInt32LE(96000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(96000, 40);
for (let i = 0; i < 36000; i++) wav.writeInt16LE(14000 * Math.sin(i * 0.04 + 16 * Math.sin(i * 0.001)), 44 + i * 2);
await writeFile(sound, wav);
const speech = profiles && process.argv.includes("--experience") && process.env.MEETING_TEST_SPEECH;
const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + (speech || sound), "--mute-audio"],
});
const click = (page, name) => page.getByRole("button", { name, exact: true }).click();
const shown = (page, text) => page.getByText(text, { exact: true }).first().waitFor();
const signals = [];
const errors = [];
async function open(host = false, cookie) {
    const page = await browser.newPage({ viewport: { width: app ? 1360 : 1160, height: 840 } });
    if (cookie) await page.context().addCookies([cookie]);
    if (host)
        await page
            .context()
            .grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"], { origin: url });
    page.setDefaultTimeout(testSite ? 60000 : app ? 25000 : 14000);
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
        if (!profiles && msg.type() === "error")
            console.error(
                msg
                    .text()
                    .slice(0, 160)
                    .replace(/pk\..*/, "..."),
            );
    });
    page.on("request", (request) => {
        const target = new URL(request.url());
        if (process.argv.includes("--experience") &&
            (target.hostname === "huggingface.co" || target.hostname.endsWith(".hf.co"))) return;
        if (app && ["api.mapbox.com", "events.mapbox.com", ""].includes(target.hostname)) return;
        if (
            !request.url().startsWith(url) ||
            (site ? !profiles && target.pathname.startsWith("/api/chat") : target.pathname.startsWith("/api/"))
        )
            errors.push("unexpected request " + target.pathname);
    });
    await page.addInitScript(() => {
        window.capture = 0;
        window.pcs = [];
        window.RTCPeerConnection = class extends RTCPeerConnection {
            constructor(opts) {
                super(opts);
                window.pcs.push(this);
            }
        };
        const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = (options) => {
            window.capture++;
            return get(options);
        };
    });
    if (host && process.env.PROBE && app) {
        await page.route(url + "meeting.js", async (route) => {
            const response = await route.fetch();
            const body =
                (await response.text()) +
                `
                const original=KamooniCall;
                KamooniCall={...original,prepareRoom(...args){
                    const room=original.prepareRoom(...args);
                    window.room=room;window.events=[];
                    for(const e of ["participantConnected","participantDisconnected","localTrackSubscribed"])
                        room.on(e,()=>window.events.push(e));
                    return room;
                }};
            `;
            await route.fulfill({ contentType: "text/javascript", body });
        });
    } else if (host && process.env.PROBE) {
        // Only this test context can inspect the real SDK Room and its events.
        const source = (await readFile("meeting.jsx", "utf8")).replace(
            "current.current = next;",
            `
            current.current = next;
            window.room = next;
            window.events = [];
            for (const e of ["participantConnected","participantDisconnected","localTrackSubscribed"])
                next.on(e, () => window.events.push(e));
        `,
        );
        const bundle = await build({
            stdin: { contents: source, loader: "jsx", resolveDir: process.cwd() },
            bundle: true,
            jsx: "automatic",
            minify: true,
            write: false,
        });
        await page.route(url + "meeting.js", (route) =>
            route.fulfill({ contentType: "text/javascript", body: Buffer.from(bundle.outputFiles[0].contents) }),
        );
    }
    page.on("websocket", (ws) =>
        ws.on("framereceived", ({ payload }) => {
            if (!new URL(ws.url()).pathname.startsWith("/rtc")) return;
            const { message } = SignalResponse.fromBinary(payload);
            if (host) signals.push(message);
            if (message.case === "join") {
                page.joins = (page.joins ?? 0) + 1;
                page.info = message.value.participant;
                if (host) console.log("host joined", message.value.room.numParticipants);
            }
        }),
    );
    if (
        ["--covers", "--calendar", "--settings", "--event-filters", "--checklist", "--attendance"].some((flag) =>
            process.argv.includes(flag),
        )
    ) {
        await page.route("**/*", (route) => (route.request().url().startsWith(url) ? route.continue() : route.abort()));
        return page;
    }
    if (profiles) {
        await page.route(/^https?:\/\/(?!localhost:3214\/)/, (route) => route.abort());
        if (process.argv.includes("--experience"))
            await page.route(/^https:\/\/(?:huggingface\.co|[\w.-]+\.hf\.co)\//, (route) => route.continue());
        // A deterministic empty base layer lets Mapbox project the real application pins offline.
        await page.route(/^https:\/\/api\.mapbox\.com\/styles\/v1\//, (route) =>
            route.fulfill({
                json: {
                    version: 8,
                    sources: {},
                    layers: [{ id: "base", type: "background", paint: { "background-color": "#29455d" } }],
                },
            }),
        );
    }
    await page.goto(app ? url + "dev/meeting" : url, { timeout: 120000, waitUntil: "domcontentloaded" });
    return page;
}
const captures = (page) => page.evaluate(() => window.capture);
async function media(page) {
    await page.waitForFunction(
        () =>
            [...document.querySelectorAll("video")].some((v) => v.videoWidth > 0 && v.currentTime > 0.2 && !v.paused) &&
            [...document.querySelectorAll("audio")].some((a) => a.currentTime > 0.2 && !a.paused && !a.muted),
    );
    await page.waitForFunction(async () => {
        const stats = (await Promise.all(window.pcs.map(async (pc) => [...(await pc.getStats()).values()]))).flat();
        const incoming = stats.filter((s) => s.type === "inbound-rtp");
        return incoming.some((s) => s.framesDecoded > 1) && incoming.some((s) => s.totalAudioEnergy > 0);
    });
}
async function checkHost(host, hidden) {
    await shown(host, below);
    assert.equal(await host.locator(".tile").count(), 1);
    assert(
        !signals.some((m) =>
            ["trackSubscribed", "subscribedQualityUpdate", "subscribedAudioCodecUpdate", "refreshToken"].includes(
                m.case,
            ),
        ),
    );
    for (const m of signals) {
        assert.notEqual(m.case, "roomUpdate");
        for (const value of hidden)
            assert(
                !JSON.stringify(m, (_, v) => (typeof v === "bigint" ? String(v) : v)).includes(value),
                "hidden identity or SID in host signaling",
            );
    }
    if (process.env.PROBE)
        assert.deepEqual(
            await host.evaluate(() => [
                window.room.numParticipants,
                window.room.numPublishers,
                window.room.remoteParticipants.size,
                window.events,
            ]),
            [0, 0, 0, []],
        );
}
let host, guest;
try {
    if (app) {
        const { verifyMap } = profiles
            ? await import("./verify-profiles.mjs")
            : site
              ? await import("./verify-site.mjs")
              : await import("./verify-map.mjs");
        await verifyMap({ open, click, shown, captures, media, checkHost, below, url });
        assert.deepEqual(errors, []);
    } else {
        host = await open(true);
        await shown(host, "Var värd");
        await click(host, "Kopiera länk");
        assert.equal(await host.evaluate(() => navigator.clipboard.readText()), url);
        if (process.env.SHOTS) await host.screenshot({ path: process.env.SHOTS + "/lobby.png" });
        await click(host, "Var värd");
        await click(host, "Starta som värd");
        await shown(host, below);
        assert.equal(await captures(host), 0);
        await click(host, "Kamera av");
        await shown(host, "Kamera på");
        await shown(host, "Mikrofon av");
        await click(host, "Mikrofon av");
        await shown(host, "Mikrofon på");
        await host.locator(".speaking").waitFor();
        await checkHost(host, []);
        await click(host, "Glob");
        await shown(host, "Inga profiler visas på globen ännu");
        await click(host, "Visa mig på globen");
        await host.locator(".pin video").waitFor();
        console.log("host controls OK");
        guest = await open();
        await click(guest, "Titta anonymt");
        await shown(guest, "Du tittar anonymt");
        await media(guest);
        if (process.env.SHOTS) await guest.screenshot({ path: process.env.SHOTS + "/watch.png" });
        const { identity, sid, permission, name, metadata, attributes } = guest.info;
        assert.deepEqual(
            [
                permission.hidden,
                permission.canSubscribe,
                permission.canPublish,
                permission.canPublishData,
                name,
                metadata,
                attributes,
            ],
            [true, true, false, false, "", "", {}],
        );
        await checkHost(host, [identity, sid]);
        console.log("anonymous audio/video and grants OK");
        await click(guest, "Glob");
        await guest.waitForFunction(() => document.querySelector(".pin video")?.currentTime > 0.1);
        await guest.locator(".talking .pin").waitFor();
        assert.equal(await guest.locator(".pin").count(), 1);
        assert.equal(await guest.locator(".sharing").count(), 0);
        assert.equal(await host.locator(".pin").count(), 1);
        assert.equal(await guest.locator("audio").count(), 1);
        assert.equal(await guest.evaluate(async () => (await fetch("/pin", { method: "POST" })).status), 403);
        await click(guest, "Visa profil för Alex");
        await shown(guest, "Solgläntan");
        await click(guest, "Stäng profil");
        await checkHost(host, [identity, sid]);
        console.log("anonymous globe, no sharing, live marker and speaking ring OK");
        await click(guest, "Delta");
        await shown(guest, "Syns som Kim");
        await checkHost(host, [identity, sid]);
        await click(guest, "Avbryt");
        await media(guest);
        await checkHost(host, [identity, sid]);
        assert.equal(await captures(guest), 0);
        if (process.env.BUCKETS) {
            const more = await Promise.all(
                Array.from({ length: 4 }, async () => {
                    const viewer = await open();
                    await click(viewer, "Titta anonymt");
                    await shown(viewer, "Du tittar anonymt");
                    return viewer;
                }),
            );
            await shown(host, "5–9 anonymous viewers");
            assert.deepEqual(await status(), { active: true, enabled: true, range: "5–9 anonymous viewers" });
            await more[0].close();
            await checkHost(
                host,
                more.flatMap((p) => [p.info.identity, p.info.sid]),
            );
            await Promise.all(more.slice(1).map((p) => p.close()));
            console.log("5 and 4 viewer buckets OK");
        }
        await host.getByRole("switch").click();
        await shown(guest, "Värden har stängt av anonym visning.");
        assert.equal(
            (await fetch(url + "watch", { method: "POST", headers: { Origin: url.slice(0, -1) } })).status,
            403,
        );
        await checkHost(host, [identity, sid]);
        await host.getByRole("switch").click();
        await click(guest, "Titta anonymt");
        await media(guest);
        const second = guest.info;
        assert.notEqual(second.identity, identity);
        await checkHost(host, [identity, sid, second.identity, second.sid]);
        console.log("preview, cancel, off/on and host privacy OK");
        await click(guest, "Delta");
        await click(guest, "Bekräfta och delta");
        await host.locator(".badge").filter({ hasText: "Kim" }).waitFor();
        await shown(guest, "Kamera av");
        await shown(guest, "Mikrofon av");
        assert.notEqual(guest.info.identity, second.identity);
        assert.equal(await captures(guest), 0);
        await guest.context().grantPermissions(["camera", "microphone"], { origin: url });
        await click(guest, "Mikrofon av");
        await shown(guest, "Mikrofon på");
        await shown(guest, "Kamera av");
        await click(guest, "Kamera av");
        await shown(guest, "Kamera på");
        await media(host);
        await media(guest);
        await host.waitForFunction(
            () =>
                document.querySelectorAll(".tile video").length === 2 &&
                [...document.querySelectorAll("video")].every((v) => v.videoWidth > 0),
        );
        assert.equal(await host.locator(".pin").count(), 1);
        await click(guest, "Visa mig på globen");
        await host.waitForFunction(() => document.querySelector('.pin[aria-label$="Kim"] video')?.currentTime > 0.1);
        assert.equal(await host.locator("audio").count(), 1);
        await click(host, "Mikrofon på");
        await host.locator('.talking .pin[aria-label$="Kim"]').waitFor();
        assert.equal(await host.locator(".talking").count(), 1);
        await click(host, "Visa profil för Kim");
        await shown(host, "Månbukten");
        if (process.env.SHOTS) await host.screenshot({ path: process.env.SHOTS + "/live.png", fullPage: true });
        await click(host, "Kamera på");
        await click(guest, "Kamera på");
        await shown(guest, "Kamera av");
        await shown(guest, "Mikrofon på");
        await host.waitForFunction(() => document.querySelectorAll(".pin .avatar").length === 2);
        await host.setViewportSize({ width: 1320, height: 940 });
        await host.locator('.talking .pin[aria-label$="Kim"]').waitFor();
        if (process.env.SHOTS) await host.screenshot({ path: process.env.SHOTS + "/globe.png", fullPage: true });
        await click(host, "Stäng profil");
        await host.setViewportSize({ width: 375, height: 812 });
        assert(await host.evaluate(() => document.documentElement.scrollWidth === innerWidth));
        if (process.env.SHOTS) await host.screenshot({ path: process.env.SHOTS + "/mobile.png", fullPage: true });
        const marker = host.getByRole("button", { name: "Visa profil för Kim" });
        const before = await marker.boundingBox();
        const box = await host.locator(".drag").boundingBox();
        const midX = box.x + box.width / 2,
            midY = box.y + box.height / 2;
        await host.mouse.move(midX, midY);
        await host.mouse.down();
        await host.mouse.move(midX - 55, midY + 15, { steps: 5 });
        await host.mouse.up();
        assert(Math.abs((await marker.boundingBox()).x - before.x) > 10);
        await click(host, "Återställ globen");
        await click(host, "Zooma in");
        await host.locator(".drag").press("ArrowLeft");
        assert.notEqual((await marker.boundingBox()).x, before.x);
        await click(host, "Återställ globen");
        await marker.click();
        await click(guest, "Dölj mig på globen");
        await marker.waitFor({ state: "detached" });
        assert.equal(await host.locator(".profile").count(), 0);
        await click(host, "Dölj mig på globen");
        await shown(guest, "Inga profiler visas på globen ännu");
        await click(guest, "Visa mig på globen");
        await marker.waitFor();
        assert.equal(await host.locator(".profile").count(), 0);
        await click(guest, "Dölj mig på globen");
        await marker.waitFor({ state: "detached" });
        await click(host, "Video");
        await click(guest, "Video");
        assert.equal(await host.locator(".space").count(), 0);
        assert.equal(await host.locator("audio").count(), 1);
        console.log("remote opt-in, video, active speaker, profile, mobile, rotation and opt-out OK");
        await click(guest, "Mikrofon på");
        await shown(guest, "Mikrofon av");
        await click(guest, "Lämna");
        await host.waitForFunction(() => document.querySelectorAll(".tile").length === 1);
        await click(host, "Lämna");
        await shown(host, "Var värd");
        assert.deepEqual(errors, []);
        console.log("visible rejoin, two-way media and leave OK");
    }
} catch (error) {
    if (process.env.SHOTS && host) await host.screenshot({ path: process.env.SHOTS + "/failed.png" });
    for (const page of [host, guest]) if (page) console.error(await page.locator("body").innerText());

    console.error(errors, [...new Set(signals.map((s) => s.case))]);
    throw error;
} finally {
    await browser.close();
    await unlink(sound);
}
