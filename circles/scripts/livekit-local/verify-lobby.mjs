import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyLobby({ a, b, db, client, open, click, shown, captures, media, checkHost, below, url }) {
    assert.equal(url, "http://localhost:3214/");
    const own = { createdBy: a.owned.did, circleId: a.id };
    const log = (s) => console.log("Lobby: " + s);
    const pages = [];
    const page = async (host, cookie) => {
        const p = await open(host, cookie);
        pages.push(p);
        p.on("pageerror", (e) => log("page error " + e.name + " hydration=" + /hydration/i.test(e.message)));
        return p;
    };
    const screen = async (p, name) => {
        if (process.env.SHOTS)
            await p.screenshot({ path: join(process.env.SHOTS, name + ".png"), animations: "disabled" });
    };
    const api = async (id, path = "status") => {
        const r = await fetch(url + path, {
            method: path === "status" ? "GET" : "POST",
            headers: { "X-Meeting-Event": id, origin: url.slice(0, -1) },
        });
        const data = await r.json();
        return { ...data, code: r.status };
    };
    const invites = async () => await (await fetch(url + "meeting-invitations")).json();
    const go = (p, target) => p.goto(target, { waitUntil: "domcontentloaded", timeout: 140000 });
    let key;
    try {
        await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "events" } });
        if (process.argv.includes("--discovery")) {
            const reader = await page(false, b.cookie);
            await go(reader, url + "circles/" + a.handle + "/home");
            await shown(reader, a.name);
            const host = await page(true, a.cookie);
            await click(host, "Start meeting");
            await click(host, "Start as host");
            await shown(host, below);
            await host.getByRole("switch", { name: "Invite via my profile" }).click();
            await reader.locator("[data-live-invite]").first().waitFor();
            log("profile card OK");
            await go(reader, url + "explore");
            const badge = reader.locator("[data-meeting-badge]").first();
            await badge.waitFor({ state: "attached", timeout: 45000 });
            await badge.evaluate((el) => el.parentElement.click());
            await reader.locator("[data-live-invite]").first().waitFor();
            await reader.locator("[data-live-invite]").first().getByText("Join meeting", { exact: true }).click();
            await shown(reader, "Joining as " + b.name);
            await click(reader, "Cancel");
            assert(!reader.info);
            await click(host, "Leave");
            assert.equal((await invites()).length, 0);
            log("Explore badge, side panel, preview without participation and leave OK");
            return;
        }
        key = a.id + "/event_image_synthetic.webp";
        await client.putObject(
            process.env.MINIO_BUCKET,
            key,
            await readFile("public/images/default-heroes/kamooni-hero-03.webp"),
            { "Content-Type": "image/webp" },
        );
        const data = {
            ...own,
            title: "Samtal om framtidens städer",
            description: "Ett öppet samtal om gröna kvarter, lokala initiativ och nya sätt att mötas.",
            stage: "open",
            visibility: "public",
            createdAt: new Date(),
            hostCircleIds: [a.id],
            startAt: new Date(Date.now() - 60000),
            endAt: new Date(Date.now() + 3600000),
            images: [{ name: "Cover", type: "image/webp", fileInfo: { url: "/storage/" + key } }],
            isVirtual: true,
            kamooniMeeting: true,
            allowMeetingGuests: true,
        };
        const insert = async (patch) => String((await db.Events.insertOne({ ...data, ...patch })).insertedId);
        const allDay = new Date();
        allDay.setUTCHours(0, 0, 0, 0);
        const id = await insert(
                process.argv.includes("--follow") ? { allDay: true, startAt: allDay, endAt: allDay } : {},
            ),
            priv = await insert({ visibility: "private" }),
            closed = await insert({ allowMeetingGuests: false }),
            draft = await insert({ stage: "draft" });
        for (const other of [priv, draft]) {
            const state = await api(other);
            assert.equal(state.code, 404);
            assert(!state.event);
            assert.equal((await api(other, "preview-join")).code, 404);
        }
        const res = await api(closed);
        log("public read " + res.code);
        assert.equal(res.event?.title, data.title);
        assert.equal(res.event.allowed, false);
        assert.equal((await api(closed, "watch")).code, 403);
        assert.equal((await api(id, "preview-host")).code, 403);
        assert.equal((await api(id, "share-meeting")).code, 403);
        assert((await api(id)).event?.allowed);
        await db.Circles.updateOne(a.owned, { $set: { "accessRules.events.view": ["members"] } });
        assert.equal((await api(id)).code, 404);
        await db.Circles.updateOne(a.owned, { $set: { "accessRules.events.view": ["everyone"] } });
        log("private, draft, membership, guest switch and unauthenticated hosting protected");
        const link = url + "dev/meeting?event=" + id;
        const host = await page(true, a.cookie);
        await go(host, link);
        await click(host, "Start meeting");
        await click(host, "Start as host");
        await shown(host, below);
        if (process.argv.includes("--follow")) {
            const state = (await api(id)).event;
            assert.equal(state.ends, +allDay + 86400000 - 1);
            const reader = await page(false, b.cookie);
            await go(reader, link);
            await click(reader, "Join meeting");
            await shown(reader, "Joining as " + b.name);
            await click(reader, "Confirm and join");
            await shown(reader, "Camera off");
            const button = host.getByRole("button", { name: "View profile for " + b.name, exact: true });
            await button.first().waitFor();
            await click(reader, "Show on map");
            await click(reader, "Choose a point on the globe");
            const canvas = reader.locator("canvas.mapboxgl-canvas");
            const box = await canvas.boundingBox();
            await canvas.click({ position: { x: box.width * 0.61, y: box.height * 0.5 } });
            await click(reader, "Share selected location");
            await shown(reader, "Hide from map");
            const pin = host.locator(".live-pin").getByRole("button", { name: b.name, exact: true });
            await pin.click();
            const panel = host.locator("[data-meeting-preview]");
            const profile = panel.getByRole("link", { name: "Open Kamooni profile" });
            assert.equal(await profile.getAttribute("href"), "/circles/" + b.handle + "/home");
            const follow = panel.getByRole("button", { name: "Follow", exact: true });
            await follow.click();
            await follow.waitFor({ state: "hidden" });
            assert.equal(await db.Members.countDocuments({ userDid: a.owned.did, circleId: b.id }), 1);
            assert.equal(
                await db.UserRelationships.countDocuments({
                    fromDid: a.owned.did,
                    toDid: b.owned.did,
                    isFollowing: true,
                }),
                1,
            );
            await click(host, "Close profile");
            await click(host, "Video");
            await button.click();
            await panel.locator('[title="Add bookmark"]').waitFor();
            assert.equal(await follow.count(), 0);
            await click(host, "Close profile");
            await click(reader, "Leave");
            const visitor = await page(false);
            await go(visitor, link);
            await click(visitor, "Join meeting");
            await visitor.getByLabel("Guest name (optional)").fill("Lin");
            await click(visitor, "Confirm and join");
            await host.getByRole("button", { name: "View profile for Lin · Guest", exact: true }).click();
            await panel.getByText("Lin · Guest", { exact: true }).first().waitFor();
            assert.equal(await follow.count(), 0);
            await click(visitor, "Leave");
            await click(host, "Leave");
            log("all-day event, follow from meeting, persisted membership, re-open and guest card OK");
            return;
        }
        await click(host, "Video");
        if (process.argv.includes("--dock")) {
            const restore = host.getByRole("button", { name: "Back to meeting" });
            const dock = host.locator(".call-dock");
            const joins = host.joins;
            assert.equal(await host.getByRole("link", { name: "Möte", exact: true }).count(), 0);
            await host.locator(".back-event").click();
            await restore.waitFor();
            await host.getByRole("link", { name: "Back to Events" }).waitFor();
            assert.equal(await dock.locator(".view-switch, .back-event, .pin-action, .call-heading").count(), 0);
            assert.equal(await dock.getByRole("button").count(), 4);
            await click(host, "Mic off");
            await dock.getByRole("button", { name: "Mic on" }).waitFor();
            await click(host, "Mic on");
            await dock.getByRole("button", { name: "Mic off" }).waitFor();
            if (process.env.SHOTS)
                await dock.screenshot({
                    path: join(process.env.SHOTS, "kamooni-minimote.png"),
                    animations: "disabled",
                });
            await restore.click({ position: { x: 30, y: 68 } });
            await host.waitForURL(link);
            await host.locator(".room-video").waitFor();
            assert.equal(host.joins, joins);
            await click(host, "Map");
            await host.getByRole("link", { name: "Explore", exact: true }).click();
            await host.waitForURL(url + "explore");
            await host.getByText("Events", { exact: true }).first().click();
            await host.getByRole("link", { name: "Plan an event" }).first().waitFor();
            await host.setViewportSize({ width: 390, height: 844 });
            await restore.waitFor();
            assert(
                await dock.evaluate(
                    (el) => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1,
                ),
            );
            await restore.focus();
            await host.keyboard.press("Enter");
            await host.waitForURL(link);
            await host.locator(".room-map").waitFor();
            assert.equal(host.joins, joins);
            await click(host, "Leave");
            log("dock controls, mouse/keyboard, video/map restoration, mobile, event link, rail and same session OK");
            return;
        }
        await click(host, "Camera off");
        await shown(host, "Camera on");
        await click(host, "Mic off");
        assert.equal((await invites()).length, 0);
        const share = host.getByRole("switch", { name: "Invite via my profile" });
        await share.click();
        await host.locator(".room-share [aria-checked=true]").waitFor();
        const list = await invites();
        assert.equal(list.length, 1);
        assert.equal(list[0].handle, a.handle);
        assert.equal(list[0].eventId, id);
        assert(!JSON.stringify(list).includes(a.owned.did));
        assert(!("location" in list[0]));
        log("host, voluntary public invitation and minimal fields OK");
        const guest = await page(false);
        await go(guest, link);
        await shown(guest, data.title);
        await guest.waitForFunction(() => document.querySelector(".event-brief img")?.naturalWidth > 0);
        await guest.locator('.guest-nudge a[href^="/signup"]').waitFor();
        await screen(guest, "kamooni-event");
        await click(guest, "Watch anonymously");
        await media(guest);
        assert(guest.info.permission.hidden);
        assert.equal(await captures(guest), 0);
        assert.equal((await invites()).length, 1);
        await checkHost(host, [guest.info.identity]);
        await click(guest, "Video");
        assert.equal(await guest.locator(".room-share,.pin-action").count(), 0);
        const signup = guest.locator('.guest-nudge a[href^="/signup"]');
        assert.equal(await signup.getAttribute("target"), "_blank");
        const popup = guest.waitForEvent("popup");
        await signup.click();
        const account = await popup;
        await account.waitForURL(/\/signup/, { waitUntil: "commit", timeout: 60000 });
        await account.close();
        await media(guest);
        await click(guest, "Join meeting");
        await guest.getByLabel("Guest name (optional)").fill("Lin");
        await click(guest, "Cancel");
        assert(guest.info.permission.hidden);
        await click(guest, "Join meeting");
        await guest.getByLabel("Guest name (optional)").fill("Lin");
        await click(guest, "Confirm and join");
        await shown(guest, "Camera off");
        await guest.locator(".room-video .room-controls button:not([disabled])").first().waitFor();
        await host.locator(".tile").filter({ hasText: "Lin · Guest" }).waitFor();
        assert.equal(await captures(guest), 0);
        assert(!guest.info.attributes.profileHandle);
        await screen(host, "kamooni-samtal");
        log("cover, hidden viewer, guest registration link and explicit name confirmation OK");
        await guest.getByRole("button", { name: "View profile for " + a.name, exact: true }).click();
        await guest.locator("[data-meeting-preview]").waitFor();
        assert.equal(await guest.locator("[data-meeting-preview]").count(), 1);
        await screen(guest, "kamooni-profil");
        await click(guest, "Close profile");
        await guest.setViewportSize({ width: 390, height: 844 });
        await click(guest, "Hide panel");
        await guest.getByRole("button", { name: "Map", exact: true }).click();
        await guest.getByRole("button", { name: "Video", exact: true }).click();
        assert(await guest.locator(".room-active").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        await screen(guest, "kamooni-samtal-mobil");
        await click(guest, "Leave");
        await guest.context().close();
        log("integrated profile, video and mobile OK");
        const reader = await page(false, b.cookie);
        await go(reader, url + "circles/" + a.handle + "/home");
        const invite = reader.locator("[data-live-invite]").first();
        await invite.waitFor();
        await invite.getByText("Watch anonymously").click();
        await media(reader);
        assert(reader.info.permission.hidden);
        assert.equal((await invites()).length, 1);
        await share.click();
        await host.locator(".room-share [aria-checked=false]").waitFor();
        assert.equal((await invites()).length, 0);
        await click(reader, "Leave");
        await click(host, "Leave");
        log("profile invitation, anonymous entry, withdrawal and leave OK");
    } finally {
        for (const p of pages)
            await p
                .context()
                .close()
                .catch(() => {});
        await db.Events.deleteMany(own);
        if (process.argv.includes("--follow")) {
            await db.Members.deleteMany({ userDid: a.owned.did, circleId: b.id });
            await db.UserRelationships.deleteMany({ fromDid: a.owned.did, toDid: b.owned.did });
            await db.Notifications.deleteMany({ userId: { $in: [a.owned.did, b.owned.did] } });
        }
        if (key) await client.removeObject(process.env.MINIO_BUCKET, key);
    }
}
