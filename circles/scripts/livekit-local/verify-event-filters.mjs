import assert from "node:assert/strict";

export async function verifyEventFilters({ a, b, db, req, open, url }) {
    assert.equal(url, "http://localhost:3214/");
    const { ObjectId } = req("mongodb");
    const path = (p) => url + "circles/" + p.handle + "/events";
    const page = await open(false, a.cookie);
    const errors = [];
    function checkError(message) {
        if (/hydrat|server rendered|didn't match/i.test(message)) errors.push("hydration");
    }
    page.on("pageerror", (e) => checkError(e.message));
    page.on("console", (msg) => {
        if (msg.type() === "error") checkError(msg.text());
    });
    const go = (href) => page.goto(href, { waitUntil: "load", timeout: 150000 });
    const created = page.locator("#includeCreated");
    const participating = page.locator("#includeParticipating");
    const event = (p, title) => ({
        _id: new ObjectId(),
        title,
        circleId: p.id,
        hostCircleIds: [p.id],
        createdBy: p.owned.did,
        description: "Synthetic event",
        createdAt: new Date(),
        visibility: "public",
        stage: "open",
        startAt: new Date(Date.now() + 86400000),
        endAt: new Date(Date.now() + 90000000),
    });
    const own = { ...event(a, "Synthetic created"), isVirtual: true, virtualUrl: "" };
    const other = event(b, "Synthetic attending");
    const rsvp = { eventId: String(other._id), userDid: a.owned.did, status: "going" };
    async function checkFilters(response) {
        const html = await response.text();
        await created.waitFor();
        await participating.waitFor();
        const serverFilters = html.includes('id="includeCreated"') && html.includes('id="includeParticipating"');
        console.log("Filters: SSR=" + serverFilters + " client=true hydration errors=" + errors.length);
        assert.ok(serverFilters);
        assert.equal(await created.getAttribute("aria-checked"), "true");
        assert.equal(await participating.getAttribute("aria-checked"), "true");
        assert.deepEqual(errors, []);
    }
    try {
        for (const p of [a, b]) await db.Circles.updateOne(p.owned, { $addToSet: { enabledModules: "events" } });
        await checkFilters(await go(path(a)));
        assert.equal(await page.getByRole("link", { name: "Create Event", exact: true }).count(), 0);
        console.log("Filters: empty profile without create permission OK");
        await db.Events.insertMany([own, other]);
        await db.EventRsvps.insertOne(rsvp);
        await checkFilters(await page.reload({ waitUntil: "load", timeout: 120000 }));
        const mine = page.getByText(own.title, { exact: true }).first();
        const attending = page.getByText(other.title, { exact: true }).first();
        await mine.waitFor();
        await attending.waitFor();
        await page.getByText("Missing link", { exact: true }).first().waitFor();
        assert.deepEqual(errors, []);
        await created.click();
        await mine.waitFor({ state: "hidden" });
        await attending.waitFor();
        await created.click();
        await mine.waitFor();
        await participating.click();
        await attending.waitFor({ state: "hidden" });
        await mine.waitFor();
        console.log("Filters: reload, created and participating OK");
        await page.setViewportSize({ width: 390, height: 844 });
        await checkFilters(await go(path(a) + "?view=calendar"));
        await page.locator(".fc").first().waitFor();
        await page.getByRole("tab", { name: "Timeline" }).click();
        await mine.waitFor();
        await page.setViewportSize({ width: 1360, height: 840 });
        const visitor = await go(path(b));
        await attending.waitFor();
        assert.ok(!(await visitor.text()).includes('id="includeCreated"'));
        assert.equal((await created.count()) + (await participating.count()), 0);
        assert.deepEqual(errors, []);
        console.log("Filters: mobile calendar, timeline and other profile OK");
    } finally {
        await page.context().close();
        await db.EventRsvps.deleteOne(rsvp);
        for (const item of [own, other]) await db.Events.deleteOne({ _id: item._id, createdBy: item.createdBy });
    }
}
