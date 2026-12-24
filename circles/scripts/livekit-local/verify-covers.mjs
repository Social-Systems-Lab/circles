import assert from "node:assert/strict";
import { join } from "node:path";

// Run with --profiles --covers. verify-profiles guards the disposable local DB and storage.
export async function verifyCovers({ a, b, db, client, open, click, url }) {
    assert.equal(url, "http://localhost:3214/");
    assert.equal(process.env.EMAIL_TRANSPORT, "mailpit");
    const own = { circleId: a.id, createdBy: a.owned.did };
    const base = url + "circles/" + a.handle + "/events";
    const host = await open(true, a.cookie);
    const visitor = await open(false, b.cookie);
    const mobile = { width: 390, height: 844 };
    const desktop = { width: 1440, height: 960 };
    const go = (page, path) => page.goto(path, { waitUntil: "domcontentloaded", timeout: 120000 });
    const shot = async (page, name) => {
        if (!process.env.SHOTS) return;
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(600);
        await page.screenshot({
            path: join(process.env.SHOTS, name + ".png"),
            animations: "disabled",
            style: "nextjs-portal{display:none!important}",
        });
    };
    const visibleImage = (page, selector) =>
        page.waitForFunction(
            (selector) => [...document.querySelectorAll(selector)].some((img) => img.naturalWidth > 100),
            selector,
        );
    try {
        await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "events" } });
        for (const [prefix, title, image, today] of [
            ["desktop", "Weekly team meeting on Kamooni", "03", false],
            ["mobile", "Community garden open studio", "06", true],
        ]) {
            const attendee = prefix === "desktop" ? "mobile" : "desktop";
            await host.setViewportSize(today ? mobile : desktop);
            await visitor.setViewportSize(today ? desktop : mobile);
            await go(host, base + "/create");
            await host.locator("#circle-select").filter({ hasText: a.name }).waitFor({ timeout: 100000 });
            await host.locator("#title").fill(title);
            await host
                .locator("#description")
                .fill(
                    today
                        ? "Meet the growers, compare ideas and plan our next workshop."
                        : "Share a project update and decide what we’ll work on next. Bring one question for the team.",
                );
            if (today) await host.locator("#allDay").click();
            const date = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
            await host
                .locator("input[type=date]")
                .nth(0)
                .fill(date(today ? 0 : 2));
            await host
                .locator("input[type=date]")
                .nth(1)
                .fill(date(today ? 1 : 2));
            await host.getByRole("radio", { name: "Video meeting", exact: true }).check();
            await host
                .locator("#multi-image-upload-input")
                .setInputFiles("public/images/default-heroes/kamooni-hero-" + image + ".webp");
            await visibleImage(host, 'img[src^="blob:"]');
            await host.locator("#title").evaluate((el) => el.scrollIntoView({ block: "start" }));
            await shot(host, prefix + "-create");
            await host.locator("[data-event-attendance]").evaluate((el) => el.scrollIntoView({ block: "center" }));
            await shot(host, prefix + "-video");
            await host
                .locator('label[for="multi-image-upload-input"]')
                .evaluate((el) => el.scrollIntoView({ block: "start" }));
            await shot(host, prefix + "-publish");
            await click(host, "Publish");
            await host.waitForURL(/events\/[0-9a-f]{24}/, { timeout: 100000 });
            const event = await db.Events.findOne({ ...own, title });
            assert.equal(event.stage, "open");
            assert.equal(event.images.length, 1);
            const id = String(event._id);
            const video = url + "dev/meeting?event=" + id;
            console.log(prefix, "published with cover");
            const joinButton = (page) =>
                page.getByRole("link", { name: today ? "Join video meeting" : "Open video lobby", exact: true });
            const cover = 'img[src*="/event_image_"]';
            await visibleImage(host, cover);
            await joinButton(host).waitFor();
            await shot(host, prefix + "-published");
            await click(host, "Copy invite link");
            const invite = await host.evaluate(() => navigator.clipboard.readText());
            assert.equal(invite, base + "/" + id + "?respond=1#event-rsvp");
            await host.getByRole("button", { name: "Copy invite link", exact: true }).waitFor();
            await click(host, "Invite");
            await host.getByRole("dialog").waitFor();
            await shot(host, prefix + "-invite");
            await host.getByRole("dialog").getByText("Invite guests by email", { exact: true }).click();
            await shot(host, prefix + "-email");
            await host.keyboard.press("Escape");
            await go(visitor, invite);
            await visibleImage(visitor, cover);
            await joinButton(visitor).waitFor();
            await shot(visitor, attendee + "-arrival");
            const actions = await visitor.getByRole("button", { name: "I’ll attend" }).boundingBox();
            assert(actions && actions.y > 0 && actions.y + actions.height < visitor.viewportSize().height - 56);
            await click(visitor, "I’ll attend");
            await visitor.getByRole("dialog").waitFor();
            await shot(visitor, attendee + "-confirm");
            await click(visitor, "Confirm attendance");
            await visitor.getByText("You’re on the list", { exact: true }).first().waitFor();
            await visitor.waitForTimeout(3000);
            await shot(visitor, attendee + "-attending");
            assert.equal((await db.EventRsvps.findOne({ eventId: id, userDid: b.owned.did })).status, "going");
            const google = await visitor
                .getByRole("link", { name: "Add to Google Calendar" })
                .first()
                .getAttribute("href");
            assert(new URL(google).searchParams.get("details").includes(video));
            await joinButton(visitor).click();
            await visitor.waitForURL(video);
            await visibleImage(visitor, ".event-brief img");
            await shot(visitor, attendee + "-lobby");
            assert.equal(await visitor.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            console.log(attendee, "invitation, RSVP, calendar URL and lobby cover OK");
        }
    } catch (error) {
        for (const [which, page] of [
            ["organizer", host],
            ["guest", visitor],
        ])
            await shot(page, "failed-" + which).catch(() => {});
        throw error;
    } finally {
        for (const page of [host, visitor])
            await page
                .context()
                .close()
                .catch(() => {});
        for (const row of await db.Events.find(own).toArray()) {
            for (const image of row.images ?? []) {
                const path = new URL(image.fileInfo.url, url).pathname;
                if (path.startsWith("/storage/" + a.id + "/event_image_"))
                    await client.removeObject(process.env.MINIO_BUCKET, path.slice(9));
            }
            await db.EventRsvps.deleteOne({ eventId: String(row._id), userDid: b.owned.did });
            await db.Events.deleteOne({ ...own, _id: row._id });
        }
    }
}
