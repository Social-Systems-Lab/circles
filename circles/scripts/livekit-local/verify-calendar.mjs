import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
export async function verifyCalendar({ a, b, db, req, open, click, url }) {
    assert.equal(url, "http://localhost:3214/");
    const { ObjectId } = req("mongodb");
    const { guestInvitationDetails } = req("./src/lib/event-guest-invitation.ts");
    const { hashToken } = req("./src/lib/data/email.ts");
    const invites = (await db.getDb()).collection("eventGuestInvitations");
    const _id = new ObjectId(),
        id = String(_id),
        token = randomBytes(32).toString("hex");
    const tokenHash = hashToken(token);
    const startAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 86400000);
    const event = {
        _id,
        circleId: a.id,
        createdBy: a.owned.did,
        hostCircleIds: [a.id],
        createdAt: new Date(),
        title: "Åska & solsken + " + "🎬".repeat(15),
        description: "Samtal, frågor; svar\nA+B & C",
        startAt,
        endAt: new Date(+startAt + 3600000),
        stage: "open",
        visibility: "public",
        isHybrid: true,
        isVirtual: true,
        kamooniMeeting: true,
        location: { precision: 2, city: "Testhamn", street: "Väg 1, Sal A" },
        recurrence: { frequency: "daily", interval: 1, count: 3 },
    };
    const key = +startAt + 86400000,
        occurrenceId = id + "_" + key;
    const link = url + "dev/meeting?event=" + occurrenceId,
        first = url + "dev/meeting?event=" + id + "_" + +startAt;
    const list = url + "circles/" + a.handle + "/events/",
        detail = list + occurrenceId;
    const cancelledKey = key + 86400000;
    const cancel = {
        seriesId: id,
        occurrenceKey: cancelledKey,
        originalStartAt: new Date(cancelledKey),
        status: "cancelled",
        createdAt: new Date(),
        updatedAt: new Date(),
    };
    let page, guest;
    const verifyIcs = (text) => {
        assert(text.startsWith("BEGIN:VCALENDAR\r\n") && text.endsWith("END:VCALENDAR\r\n"));
        assert(text.split("\r\n").every((row) => Buffer.byteLength(row) <= 75));
        const body = text.replaceAll("\r\n ", "");
        assert(body.includes("URL:" + link + "\r\n") && body.includes("Väg 1\\, Sal A") && body.includes(event.title));
        assert(!body.includes(token) && !body.includes("access_token") && !body.includes(a.owned.did));
        return body;
    };
    try {
        await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "events" } });
        await db.Events.insertOne(event);
        await db.EventOccurrences.insertOne(cancel);
        page = await open(false, a.cookie);
        const get = (path) => page.request.get(path, { timeout: 120000 });
        const item = await get(detail + "/ics");
        assert.equal(item.status(), 200);
        const body = verifyIcs(await item.text());
        assert(!body.includes(first) && body.includes("Samtal\\, frågor\\; svar\\n"));
        const feed = verifyIcs(await (await get(list + "ics")).text());
        assert(feed.includes(first) && !feed.includes(id + "_" + cancelledKey));
        assert.equal((await get(list + id + "_" + cancelledKey + "/ics")).status(), 404);
        console.log("Calendar: individual, aggregate, hybrid, UTF-8, cancellation OK");
        await page.goto(detail, { waitUntil: "domcontentloaded", timeout: 120000 });
        const google = new URL(
            await page.getByRole("link", { name: "Add to Google Calendar" }).first().getAttribute("href"),
        );
        assert.equal(google.hostname, "calendar.google.com");
        assert.equal(google.searchParams.get("text"), event.title);
        assert.equal(google.searchParams.get("location"), event.location.city);
        assert.equal(google.searchParams.get("details"), event.description + "\n\n" + link);
        await page.getByText("Öppnar 15 minuter före start.", { exact: false }).first().waitFor();
        await click(page, "Invite to this meeting");
        await page.getByText("Invite guests by email", { exact: true }).click();
        await page.locator("details a").filter({ hasText: link }).waitFor();
        console.log("Calendar: Google URL and live invitation preview OK");
        const details = guestInvitationDetails({ ...event, occurrenceId }, new URL(url).origin);
        assert.equal(details.meetingUrl, link);
        await invites.insertOne({
            tokenHash,
            eventId: id,
            occurrenceKey: key,
            circleId: a.id,
            details,
            email: "calendar@example.invalid",
            invitedBy: a.owned.did,
            status: "pending",
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        guest = await open();
        await guest.goto(url + "event-invitations#" + token, { waitUntil: "domcontentloaded", timeout: 120000 });
        await guest.locator("#meeting").waitFor();
        assert.equal(await guest.locator("#meeting").getAttribute("href"), link);
        const download = guest.waitForEvent("download");
        await guest.locator("#download").click();
        const file = await download;
        const guestBody = verifyIcs(await req("node:fs/promises").readFile(await file.path(), "utf8"));
        assert(!guestBody.includes("/circles/") && !guestBody.includes(first));
        await file.delete();
        await guest.locator("#meeting").click();
        await guest.getByText("Logga in och återgå till mötet", { exact: true }).waitFor();
        assert.equal(guest.url(), link);
        const check = await guest.request.get(url + "status", { headers: { "X-Meeting-Event": occurrenceId } });
        assert.equal(check.status(), 404);
        const allowed = await page.request.get(url + "status", { headers: { "X-Meeting-Event": occurrenceId } });
        assert.equal(allowed.status(), 200);
        const state = await allowed.json();
        assert.equal(state.event.href, new URL(detail).pathname);
        assert.equal(state.event.allowed, false);
        await db.Events.updateOne({ _id }, { $set: { visibility: "private" } });
        await guest.context().addCookies([b.cookie]);
        const forbidden = await guest.request.get(detail + "/ics");
        assert.equal(forbidden.status(), 404);
        await db.Events.updateOne({ _id }, { $set: { stage: "cancelled" } });
        const unavailable = await guest.request.post(url + "event-invitations", {
            data: { token, operation: "calendar" },
        });
        assert.equal(unavailable.status(), 404);
        console.log("Calendar: guest page and download, access checks, cancellation OK");
    } finally {
        for (const p of [guest, page])
            await p
                ?.context()
                .close()
                .catch(() => {});
        await invites.deleteOne({ tokenHash, eventId: id });
        await db.EventOccurrences.deleteOne({ seriesId: id, occurrenceKey: cancelledKey });
        await db.Events.deleteOne({ _id, createdBy: a.owned.did });
    }
}
