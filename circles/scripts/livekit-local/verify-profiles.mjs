// Run from the isolated site-test/circles copy with Node --import tsx.
// Only generated accounts in the dedicated test database receive a session.
import { createRequire } from "node:module";
import { createHash, generateKeyPairSync } from "node:crypto";
import assert from "node:assert/strict";
import { configureSiteStorage } from "./site-storage.mjs";

export async function verifyMap({ open, click, shown, captures, media, checkHost, below, url }) {
    assert.equal(url, "http://localhost:3214/");
    assert.ok(process.cwd().replaceAll("\\", "/").endsWith("/kamooni-local/livekit/site-test/circles"));
    process.loadEnvFile(".env.local");
    const env = process.env;
    const uri = new URL(env.MONGODB_URI);
    assert.ok(
        uri.host === "127.0.0.1:27027" &&
            uri.pathname === "/circles_stage1a_test_meetings_profiles" &&
            env.CIRCLES_URL + "/" === url,
    );
    assert.ok(
        env.CIRCLES_MONGODB_DATABASE === uri.pathname.slice(1) &&
            env.MINIO_BUCKET === "kamooni-meeting-test-profiles" &&
            env.VDB_ENABLED === "false",
    );
    env.NODE_ENV = "development";
    env.KAMOONI_MAP_MEETING = "site";
    const client = await configureSiteStorage();
    const req = createRequire(process.cwd() + "/package.json");
    const created = [];
    const log = console.log;
    let db, host, guest;
    try {
        console.log = () => {}; // Silence app development diagnostics in the fixture process.
        db = req("./src/lib/data/db.ts");
        assert.ok((await db.getDb()).databaseName === env.CIRCLES_MONGODB_DATABASE);
        const { createNewUser } = req("./src/lib/data/user.ts");
        const { generateUserToken } = req("./src/lib/auth/jwt.ts");
        const { AUTH_COOKIE_NAME } = req("./src/lib/auth/cookie.ts");
        const { ensureProvisionedPersonalMembership } = req("./src/lib/data/member.ts");
        const { saveFile } = req("./src/lib/data/storage.ts");
        async function create(name, precision, color) {
            const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({
                type: "pkcs1",
                format: "pem",
            });
            const did = createHash("sha256").update(pem).digest("hex");
            const handle = "demo-" + did.slice(0, 12);
            const fixture = createNewUser(did, pem, name, handle, "user", handle + "@example.invalid", true);
            const owned = { _id: new (req("mongodb").ObjectId)(), did, handle };
            const id = String(owned._id);
            const loc = {
                precision,
                city: "Synthetic",
                street: "Private street",
                lngLat: precision === 4 ? { lng: -37, lat: 33 } : { lng: 102.231, lat: 35.487 },
            };
            await db.Circles.insertOne({
                ...fixture,
                ...(["--covers", "--experience", "--events", "--calendar", "--settings", "--attendance", "--lobby"].some((flag) =>
                    process.argv.includes(flag),
                )
                    ? {
                          description: "Synthetic participant",
                          communityGuidelinesAcceptance: Object.fromEntries(
                              req("./src/lib/community-guidelines.ts").COMMUNITY_GUIDELINE_RULE_IDS.map((id) => [
                                  id,
                                  { accepted: true, acceptedAt: new Date() },
                              ]),
                          ),
                      }
                    : {}),
                ...owned,
                accountStatus: "active",
                verificationStatus: "unverified",
                completedOnboardingSteps: req("./src/models/models.ts").ONBOARDING_STEPS,
                location: loc,
            });
            const data = { owned, id, loc, name, handle };
            created.push(data);
            await ensureProvisionedPersonalMembership(did, id);
            const bytes = await req("sharp")({ create: { width: 96, height: 96, channels: 3, background: color } })
                .png()
                .toBuffer();
            const file = await saveFile(new File([bytes], "synthetic.png", { type: "image/png" }), "picture", id, true);
            data.picture = file.url;
            await db.Circles.updateOne(owned, { $set: { picture: file } });
            data.cookie = { name: AUTH_COOKIE_NAME, value: await generateUserToken(did), httpOnly: true, url };
            return data;
        }
        const a = await create("Demo Nora", 4, "#50afce");
        const b = await create("Demo Teo", 2, "#f5777e");
        console.log = log;
        if (process.argv.includes("--covers")) {
            const { verifyCovers } = await import("./verify-covers.mjs");
            return await verifyCovers({ a, b, db, client, open, click, url });
        }
        if (process.argv.includes("--experience")) {
            const { verifyExperience } = await import("./verify-experience.mjs");
            return await verifyExperience({a, b, db, open, click, shown, url, req});
        }
        if (process.argv.includes("--access-change")) {
            const { verifyAccessChange } = await import("./verify-access-change.mjs");
            return await verifyAccessChange({ a, db, open, url });
        }
        if (process.argv.includes("--lobby")) {
            const { verifyLobby } = await import("./verify-lobby.mjs");
            return await verifyLobby({ a, b, db, client, open, click, shown, captures, media, checkHost, below, url });
        }
        if (process.argv.includes("--attendance")) {
            const { verifyAttendance } = await import("./verify-attendance.mjs");
            return await verifyAttendance({ a, db, open, click, url });
        }
        if (process.argv.includes("--checklist")) {
            const { verifyChecklist } = await import("./verify-checklist.mjs");
            return await verifyChecklist({ a, b, db, req, open, url });
        }
        if (process.argv.includes("--event-filters")) {
            const { verifyEventFilters } = await import("./verify-event-filters.mjs");
            return await verifyEventFilters({ a, b, db, req, open, url });
        }
        if (process.argv.includes("--settings")) {
            const { verifySettings } = await import("./verify-settings.mjs");
            return await verifySettings({ a, db, open, click, url });
        }
        if (process.argv.includes("--calendar")) {
            const { verifyCalendar } = await import("./verify-calendar.mjs");
            return await verifyCalendar({ a, b, db, req, open, click, url });
        }
        if (process.argv.includes("--events")) {
            const { verifyEvents } = await import("./verify-events.mjs");
            return await verifyEvents({ a, b, db, open, click, shown, captures, media, checkHost, below, url });
        }
        const img = async (page, selector, person) =>
            page.waitForFunction(
                ({ selector, pic }) =>
                    [...document.querySelectorAll(selector + " img")].some(
                        (el) => el.naturalWidth > 0 && decodeURIComponent(el.src).includes(pic),
                    ),
                { selector, pic: person.picture },
            );
        const pin = (page, p) => page.locator(".live-pin").getByRole("button", { name: p.name, exact: true });
        async function verifyIdentity(page, p, role) {
            const info = page.info;
            assert.equal(info.name, p.name);
            assert.ok(info.identity !== p.owned.did && !info.metadata);
            assert.deepEqual(info.attributes, {
                meetingRole: role,
                profileHandle: p.handle,
                profilePicture: p.picture,
            });
            assert(!JSON.stringify(info.attributes).includes("example.invalid"));
            await img(page, ".tile", p);
        }
        host = await open(true, a.cookie);
        const previewStatus = () =>
            host.evaluate(async () => (await fetch("/preview-host", { method: "POST" })).status);
        await db.Circles.updateOne(a.owned, { $set: { isPublic: false } });
        assert.equal(await previewStatus(), 403);
        await db.Circles.updateOne(a.owned, { $set: { isPublic: true } });
        assert.equal(await previewStatus(), 200);
        assert.equal(
            await host.evaluate(async () => (await fetch("/dev/meeting/identity", { method: "POST" })).status),
            404,
        );
        await click(host, "Start meeting");
        await shown(host, "Joining as " + a.name + " · Host");
        await img(host, '[role="dialog"]', a);
        await db.Circles.updateOne(a.owned, { $set: { name: "Changed after preview" } });
        await click(host, "Start as host");
        await shown(host, "Preview your profile again.");
        await db.Circles.updateOne(a.owned, { $set: { name: a.name } });
        await click(host, "Start meeting");
        await shown(host, "Joining as " + a.name + " · Host");
        assert.equal(
            await host.evaluate(
                async () =>
                    (
                        await fetch("/host", {
                            method: "POST",
                            headers: { "X-Meeting-Preview": "forged" },
                            body: "forged",
                        })
                    ).status,
            ),
            409,
        );
        assert.equal(await host.locator(".live-pin").count(), 0);
        await click(host, "Start as host");
        await shown(host, below);
        await verifyIdentity(host, a, "host");
        await click(host, "Camera off");
        await shown(host, "Camera on");
        await click(host, "Mic off");
        guest = await open(false, b.cookie);
        await click(guest, "Watch anonymously");
        await shown(guest, "Watching anonymously");
        const anon = guest.info;
        assert(
            anon.permission.hidden &&
                !anon.permission.canPublish &&
                !anon.permission.canPublishData &&
                anon.permission.canSubscribe,
        );
        assert(!anon.name && !anon.metadata && !Object.keys(anon.attributes).length);
        await media(guest);
        await checkHost(host, [anon.identity, anon.sid, b.handle, b.name]);
        assert.equal(await guest.locator(".live-pin,.pin-action").count(), 0);
        log("Session, preview, rejected forged identity, signed-in hidden observer and media OK");
        await click(host, "Show on map");
        await shown(host, "Share my public profile location");
        assert.equal(await guest.locator(".live-pin").count(), 0);
        await click(host, "Share my public profile location");
        await pin(guest, a).waitFor();
        await guest.locator(".live-pin.talking video").waitFor();
        assert.equal(await guest.locator("[data-meeting-pin]").getAttribute("data-lng"), "-37");
        await click(host, "Camera on");
        await img(guest, ".tile", a);
        await guest.waitForFunction((pic) => {
            const face = document.querySelector(".live-pin [data-marker-face]");
            return face && decodeURIComponent(face.style.backgroundImage).includes(pic) && !face.querySelector("video");
        }, a.picture);
        await pin(guest, a).hover();
        await guest.locator(".map-marker-preview-popup").getByText(a.name, { exact: true }).waitFor();
        assert(
            await guest
                .locator(".map-marker-preview-popup")
                .evaluate(
                    (el, pic) => el.innerHTML.includes(pic) || el.innerHTML.includes(encodeURIComponent(pic)),
                    a.picture,
                ),
        );
        await pin(guest, a).click();
        await img(guest, "[data-meeting-preview]", a);
        const profile = guest.getByRole("link", { name: "Open Kamooni profile" });
        assert.equal(await profile.getAttribute("href"), "/circles/" + a.handle + "/home");
        await guest.evaluate(() => {
            window.anchor = document.querySelector(".participants audio");
        });
        const joins = guest.joins;
        await profile.click();
        await guest.waitForURL(url + "circles/" + a.handle + "/home");
        await img(guest, ".call-dock", a);
        assert.equal(await guest.locator(".call-dock .back-event,.call-dock .view-switch").count(), 0);
        await click(guest, "Back to meeting");
        await guest.waitForURL(url + "dev/meeting");
        await guest.locator(".room-map").waitFor();
        await click(guest, "Video");
        await img(guest, ".call-sidebar.wide", a);
        await click(guest, "Map");
        await pin(guest, a).waitFor();
        assert(
            await guest.evaluate(
                () => window.anchor === document.querySelector(".participants audio") && !window.anchor.paused,
            ),
        );
        assert.equal(guest.joins, joins);
        await checkHost(host, [anon.identity, anon.sid, b.handle, b.name]);
        log(
            "Public point, video, active speaker, remote photo, hover, panel, profile navigation and persistent session OK",
        );
        await click(guest, "Join meeting");
        await shown(guest, "Joining as " + b.name);
        await img(guest, '[role="dialog"]', b);
        await click(guest, "Cancel");
        await checkHost(host, [anon.identity, anon.sid, b.handle, b.name]);
        await click(guest, "Join meeting");
        await click(guest, "Confirm and join");
        await shown(guest, "Camera off");
        await verifyIdentity(guest, b, "join");
        assert(guest.info.identity !== anon.identity);
        assert.equal(await captures(guest), 0);
        await img(host, ".tile", b);
        if (process.env.SHOTS) {
            await click(host, "Video");
            await host.locator(".room-video .tile").nth(1).waitFor();
            await host.screenshot({ path: process.env.SHOTS + "/kamooni-video-panel.png", animations: "disabled" });
            await click(host, "Map");
        }
        assert.equal(await host.locator(".live-pin").count(), 1);
        await click(guest, "Show on map");
        await shown(guest, "Choose a point on the globe");
        assert.equal(await guest.getByText("Share my public profile location").count(), 0);
        await click(guest, "Choose a point on the globe");
        const canvas = guest.locator("canvas.mapboxgl-canvas");
        const box = await canvas.boundingBox();
        await canvas.click({ position: { x: box.width * 0.61, y: box.height * 0.5 } });
        await shown(guest, "Share selected location");
        assert.equal(await host.locator(".live-pin").count(), 1);
        await click(guest, "Share selected location");
        await pin(host, b).waitFor();
        await pin(host, b).click();
        await img(host, "[data-meeting-preview]", b);
        assert.equal(
            await host.getByRole("link", { name: "Open Kamooni profile" }).getAttribute("href"),
            "/circles/" + b.handle + "/home",
        );
        assert(
            !JSON.stringify(
                await host.evaluate(() => [...window.room.remoteParticipants.values()].map((p) => p.attributes)),
            ).includes("102.231"),
        );
        await click(guest, "Hide from map");
        await host.locator("[data-meeting-preview]").waitFor({ state: "detached" });
        await pin(host, b).waitFor({ state: "detached" });
        assert.deepEqual((await db.Circles.findOne(b.owned, { projection: { location: 1 } })).location, b.loc);
        await db.Circles.updateOne(a.owned, { $set: { "location.precision": 2 } });
        await pin(guest, a).waitFor({ state: "detached", timeout: 26000 });
        await click(guest, "Leave");
        await click(host, "Leave");
        await shown(host, "Start meeting");
        log("Confirmation, temporary map point, unpin, unchanged saved location and privacy downgrade OK");
    } finally {
        console.log = log;
        for (const page of [guest, host])
            await page
                ?.context()
                .close()
                .catch(() => {});
        for (const p of created) {
            if (p.picture?.startsWith("/storage/" + p.id + "/picture"))
                await client.removeObject(env.MINIO_BUCKET, p.picture.slice(9));
            await db.Members.deleteOne({ userDid: p.owned.did, circleId: p.id });
            await db.Circles.deleteOne(p.owned);
        }
        if (db) {
            env.NODE_ENV = "test";
            await db.closeDbForTests();
        }
    }
}
