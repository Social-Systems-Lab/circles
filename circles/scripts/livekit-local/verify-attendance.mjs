import assert from "node:assert/strict";
import { join } from "node:path";

export async function verifyAttendance({ a, db, open, click, url }) {
    assert.equal(url, "http://localhost:3214/");
    const page = await open(false, a.cookie);
    const base = url + "circles/" + a.handle + "/events";
    const own = { circleId: a.id, createdBy: a.owned.did };
    const mode = (name) => page.getByRole("radio", { name, exact: true });
    const panel = page.locator("[data-event-attendance]");
    const link = page.locator("#virtualUrl");
    const place = panel.getByText("Event location", { exact: true });
    const external = "https://example.invalid/synthetic?key=one&example=two";
    const go = async (path) => {
        const response = await page.goto(path, { waitUntil: "domcontentloaded", timeout: 150000 });
        const html = await response.text();
        await page.getByText("Primary host circle", { exact: true }).waitFor({ timeout: 100000 });
        await panel.waitFor();
        assert.ok(html.includes("How will people attend?"), "SSR must include the same meeting controls");
    };
    async function snap(name) {
        await page.evaluate(() => document.fonts.ready);
        await panel.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
        assert.ok(
            await panel.evaluate(
                (el) =>
                    el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth + 1,
            ),
        );
        if (process.env.SHOTS)
            await panel.screenshot({ path: join(process.env.SHOTS, name + ".png"), animations: "disabled" });
    }
    const save = async () => {
        await click(page, "Save changes");
        await page.waitForURL(base, { timeout: 100000, waitUntil: "commit" });
        return db.Events.findOne(own);
    };
    try {
        await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "events" } });
        await page.setViewportSize({ width: 1640, height: 1040 });
        await go(base + "/create");
        assert(await mode("In person").isChecked());
        await place.waitFor();
        assert.equal(await mode("On Kamooni").count(), 0);
        await mode("Video meeting").check();
        assert(await mode("On Kamooni").isChecked());
        const guests = page.locator("#allowMeetingGuests");
        assert.equal(await guests.getAttribute("aria-checked"), "false");
        await page.locator("#isPrivate").click();
        assert.equal(await guests.count(), 0);
        await page.locator("#isPrivate").click();
        assert.equal(await place.count(), 0);
        await panel.getByText(/11.45, 15 minutes/).waitFor();
        await snap("kamooni-video");
        await page.locator("#isRecurring").click();
        await panel.getByText(/Each date/).waitFor();
        await page.locator("#isRecurring").click();
        await page.getByText("Start Time", { exact: true }).locator("..").getByRole("combobox").click();
        await page.getByRole("option", { name: "14:30", exact: true }).click();
        await panel.getByText(/14.15, 15 minutes/).waitFor();
        await page.setViewportSize({ width: 390, height: 945 });
        await snap("kamooni-video-mobil");
        await mode("Use an external link").check();
        await link.fill(external);
        await mode("In person").check();
        assert.equal(await link.count(), 0);
        await mode("In person and online").check();
        assert.equal(await link.inputValue(), external);
        await place.waitFor();
        await mode("On Kamooni").check();
        assert.equal(await link.count(), 0);
        console.log("Attendance: mobile, desktop, clock, recurrence, modes and draft preservation OK");
        await page.setViewportSize({ width: 1360, height: 960 });
        const data = {
            ...own,
            title: "Synthetic attendance",
            description: "Synthetic description",
            stage: "open",
            visibility: "public",
            createdAt: new Date(),
            hostCircleIds: [a.id],
            startAt: new Date(Date.now() + 86400000),
            endAt: new Date(Date.now() + 90000000),
            isVirtual: true,
            isHybrid: true,
            virtualUrl: external,
            location: { precision: 2, city: "Testhamn", lngLat: { lat: 33, lng: -37 } },
        };
        const { insertedId } = await db.Events.insertOne(data);
        const edit = base + "/" + insertedId + "/edit";
        await go(edit);
        assert(await mode("In person and online").isChecked());
        assert(await mode("Use an external link").isChecked());
        assert.equal(await link.inputValue(), external);
        await mode("Video meeting").check();
        await mode("In person and online").check();
        let event = await save();
        assert(event.isHybrid && !event.isVirtual && !event.kamooniMeeting && event.virtualUrl === external);
        assert.equal(event.location.city, "Testhamn");
        console.log("Attendance: edit existing hybrid, external link and venue OK");
        await go(edit);
        await mode("Video meeting").check();
        await mode("On Kamooni").check();
        await panel.getByText(/Saving will remove/).waitFor();
        await guests.click();
        event = await save();
        assert.equal(event.allowMeetingGuests, true);
        assert(event.isVirtual && !event.isHybrid && event.kamooniMeeting && !event.virtualUrl && !event.location);
        await go(edit);
        assert(await mode("On Kamooni").isChecked());
        assert.equal(await guests.getAttribute("aria-checked"), "true");
        await page.locator("#allDay").click();
        await page
            .locator("input[type=date]")
            .nth(1)
            .fill(new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10));
        event = await save();
        assert(event.allDay && event.kamooniMeeting);
        await go(edit);
        await panel.getByText(/The room opens at/).waitFor();
        assert.equal(await page.locator("#allDay").getAttribute("aria-checked"), "true");
        await mode("In person").check();
        event = await save();
        assert(!event.isHybrid && !event.isVirtual && !event.kamooniMeeting && !event.virtualUrl);
        assert.equal(event.allowMeetingGuests, false);
        console.log("Attendance: switch to Kamooni and physical, inactive data removed OK");
    } finally {
        await page.context().close();
        await db.Events.deleteMany(own);
    }
}
