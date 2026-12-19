import assert from "node:assert/strict";
export async function verifyEvents({ a, b, db, open, click, shown, captures, media, checkHost, below, url }) {
    const pages = [];
    const base = url + "circles/" + a.handle + "/events";
    const own = { createdBy: a.owned.did, circleId: a.id };
    const log = (s) => console.log("Events: " + s);
    async function newPage(host, cookie) {
        const page = await open(host, cookie);
        pages.push(page);
        return page;
    }
    const go = (page, path) => page.goto(path, { waitUntil: "domcontentloaded", timeout: 140000 });
    try {
        const host = await newPage(true, a.cookie);
        host.on("pageerror", (err) =>
            log(
                "page error " +
                    err.message
                        .slice(0, 125)
                        .replace(/[\w.-]{16,}/g, "...")
                        .replace(/\?.*/, ""),
            ),
        );
        const quick = process.argv.includes("--rooms");
        let entry, id, edited;
        if (quick) {
            await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "events" } });
            const fixture = {
                ...own,
                title: "Synthetic hybrid",
                description: "Demo",
                visibility: "public",
                stage: "open",
                hostCircleIds: [a.id],
                startAt: new Date(Date.now() - 60000),
                endAt: new Date(Date.now() + 3600000),
                createdAt: new Date(),
                isHybrid: true,
                kamooniMeeting: true,
            };
            const result = await db.Events.insertOne(fixture);
            id = String(result.insertedId);
            entry = edited = fixture;
            await go(host, url + "dev/meeting?event=" + id);
        } else {
            await host.getByRole("link", { name: "Planera ett event" }).click();
            await host.waitForURL(url + "circles/" + a.handle + "/settings/pages?from=meeting");
            const toggle = host.locator("form").getByText("Events", { exact: true }).locator("..").getByRole("switch");
            await toggle.waitFor({ timeout: 20000 });
            assert.equal(await toggle.getAttribute("aria-checked"), "false");
            await host.waitForLoadState("load");
            for (let i = 0; i < 8 && (await toggle.getAttribute("aria-checked")) !== "true"; i++) {
                await toggle.click();
                await toggle
                    .locator("xpath=self::*[@aria-checked='true']")
                    .waitFor({ timeout: 1500 })
                    .catch(() => {});
            }
            assert.equal(await toggle.getAttribute("aria-checked"), "true");
            await click(host, "Spara och fortsätt");
            await host.waitForURL(base + "/create", { waitUntil: "commit", timeout: 120000 });
            log("module enabled");
            log("create route");
            host.setDefaultTimeout(45000);
            await host.locator("#title").fill("Synthetic video");
            await host.getByText("Huvudarrangör", { exact: true }).waitFor();
            await host.locator("#circle-select").filter({ hasText: a.name }).waitFor({ timeout: 35000 });
            await shown(host, "Låst");
            await host.locator("#description").fill("Synthetic schedule");
            await host.locator("#allDay").click();
            const date = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
            await host.locator("input[type=date]").nth(0).fill(date(0));
            await host.locator("input[type=date]").nth(1).fill(date(1));
            await host.getByRole("radio", { name: "Videomöte", exact: true }).check();
            assert(await host.getByRole("radio", { name: "I Kamooni" }).isChecked());
            assert.equal(await host.locator("#virtualUrl").count(), 0);
            log("form");
            await click(host, "Publicera");
            const toast = host
                .locator("[role=status]")
                .filter({ hasText: /Fel|Kontrollera formuläret|Behörighet saknas|Sparat/ })
                .first();
            await Promise.race([
                toast.waitFor({ timeout: 30000 }),
                host.waitForURL(/events\/[0-9a-f]{24}/, { timeout: 60000 }),
            ]);
            if (await toast.isVisible()) {
                const message = await toast.innerText();
                if (!message.includes("Sparat")) {
                    log(
                        "save: " +
                            message
                                .replace(/\s+/g, " ")
                                .replace(/[\w.-]{16,}/g, "...")
                                .slice(0, 200),
                    );
                    throw Error("Event form rejected");
                }
            }
            await host.waitForURL(/events\/[0-9a-f]{24}/, { timeout: 60000 });
            entry = await db.Events.findOne({ ...own, title: "Synthetic video" });
            assert(entry?.kamooniMeeting && entry.isVirtual && !entry.virtualUrl && entry.stage === "open");
            id = String(entry._id);
            await shown(host, "Kamooni-video");
            log("created");
            await go(host, base + "/" + id + "/edit");
            await host.getByText("Huvudarrangör", { exact: true }).waitFor();
            await host.getByRole("radio", { name: "På plats och via video" }).check();
            assert(await host.getByRole("radio", { name: "I Kamooni" }).isChecked());
            await host.locator("#title").fill("Synthetic hybrid");
            await click(host, "Spara ändringar");
            await host.waitForURL(base, { timeout: 45000 });
            edited = await db.Events.findOne({ ...own, _id: entry._id });
            assert(edited.isHybrid && !edited.isVirtual && edited.kamooniMeeting);
            log("edited");
            await click(host, "Kamooni-video");
        }
        const link = url + "dev/meeting?event=" + id;
        await host.waitForURL(link);
        await shown(host, "Var värd");
        log("timeline");
        const api = async (page, key, path = "status", extra = {}) =>
            page.evaluate(
                async ({ key, path, extra }) => {
                    const r = await fetch("/" + path, {
                        method: path === "status" ? "GET" : "POST",
                        headers: { ...(key ? { "X-Meeting-Event": key } : {}), ...extra },
                    });
                    const d = await r.json();
                    return {
                        code: r.status,
                        allowed: d.event?.allowed,
                        active: d.active,
                        title: d.event?.title,
                        proof: d.proof,
                    };
                },
                { key, path, extra },
            );
        await click(host, "Kopiera länk");
        assert.equal(await host.evaluate(() => navigator.clipboard.readText()), link);
        const { _id, ...template } = edited;
        const add = async (overrides) => String((await db.Events.insertOne({ ...template, ...overrides })).insertedId);
        const other = await add({ title: "Other event" });
        const priv = await add({ title: "Private event", visibility: "private" });
        const blocked = await add({ title: "Cancelled", stage: "cancelled" });
        const later = await add({ startAt: new Date(Date.now() + 3600000), endAt: new Date(Date.now() + 7200000) });
        const ended = await add({ startAt: new Date(Date.now() - 7200000), endAt: new Date(Date.now() - 3600000) });
        const ext = await add({
            isVirtual: true,
            isHybrid: false,
            kamooniMeeting: false,
            virtualUrl: "https://example.invalid/video",
        });
        const series = await add({ recurrence: { frequency: "daily", interval: 1, count: 3 } });
        const first = series + "_" + new Date(edited.startAt).getTime();
        if (!quick) {
            assert((await api(host, first)).allowed);
            assert.equal((await api(host, series)).code, 404);
            assert.equal((await api(host, series + "_1")).code, 404);
            assert.equal((await api(host, ext)).code, 404);
            for (const key of [later, blocked, ended]) {
                assert.equal((await api(host, key)).allowed, false);
                assert.equal((await api(host, key, "watch")).code, 403);
                assert.equal((await api(host, key, "host")).code, 403);
            }
            assert((await api(host, priv)).allowed);
            const proof = (await api(host, id, "preview-host")).proof;
            assert.equal((await api(host, other, "host", { "X-Meeting-Preview": proof })).code, 409);
            log("time limits, series identity, cancellation, external event and room-bound confirmation OK");
        }
        await click(host, "Var värd");
        await click(host, "Starta som värd");
        await shown(host, below);
        await click(host, "Kamera av");
        await shown(host, "Kamera på");
        await click(host, "Mikrofon av");
        assert((await api(host, id)).active);
        for (const key of [other, first, ""]) assert.equal((await api(host, key)).active, false);
        const guest = await newPage(false, b.cookie);
        if (!quick) {
            for (const path of ["status", "watch", "preview-host", "join", "host"]) {
                const result = await api(guest, priv, path);
                assert.equal(result.code, 404);
                assert(!result.title);
            }
            await go(guest, base + "/" + ext);
            await guest.locator('a[href="https://example.invalid/video"]').first().waitFor();
        }
        await go(guest, base + "/" + id);
        const detailLink = guest.getByRole("link", { name: "Kamooni-video", exact: true });
        await detailLink.waitFor({ timeout: 90000 });
        assert.equal(await detailLink.getAttribute("href"), new URL(link).pathname + new URL(link).search);
        await detailLink.click();
        await guest.waitForURL(link, { timeout: 25000 });
        log("detail entry");
        await click(guest, "Titta anonymt");
        await media(guest);
        assert.equal(await captures(guest), 0);
        assert(guest.info.permission.hidden);
        await checkHost(host, [guest.info.identity, b.name]);
        const joins = guest.joins;
        await guest.locator(".back-event").click();
        await guest.waitForURL(base + "/" + id);
        await guest.locator(".call-dock").waitFor();
        await click(guest, "Tillbaka till mötet");
        await guest.waitForURL(link);
        await media(guest);
        assert.equal(guest.joins, joins);
        log("private access, detail join, anonymous media and return OK");
        assert.equal(await guest.getByRole("link", { name: "Möte", exact: true }).count(), 0);
        await guest.locator(".back-event").click();
        await guest.waitForURL(base + "/" + id);
        await guest.getByRole("link", { name: "Back to Events", exact: true }).click();
        await guest
            .locator('a[href^="' + new URL(base + "/" + other).pathname + '"]')
            .first()
            .click();
        await guest.getByRole("link", { name: "Kamooni-video", exact: true }).click();
        await guest.locator(".meeting-notice").waitFor();
        await media(guest);
        assert.equal(guest.joins, joins);
        await guest.getByText("Tillbaka till samtalet", { exact: true }).click();
        await guest.waitForURL(link);
        await click(guest, "Delta");
        await click(guest, "Bekräfta och delta");
        await shown(guest, "Kamera av");
        await host.locator(".tile").filter({ hasText: b.name }).waitFor();
        const second = await newPage(false, b.cookie);
        await go(second, url + "dev/meeting?event=" + other);
        await click(second, "Var värd");
        await click(second, "Starta som värd");
        await shown(second, below);
        const direct = await newPage(false);
        await click(direct, "Var värd");
        await click(direct, "Starta som värd");
        await shown(direct, below);
        assert.equal(await second.locator(".tile").count(), 1);
        assert.equal(await direct.locator(".tile").count(), 1);
        assert.equal(await host.locator(".tile").count(), 2);
        for (const page of [direct, second]) assert.equal(await page.locator("audio,video").count(), 0);
        log("simultaneous events, direct call and switch guard OK");
        await db.Events.updateOne({ ...own, _id: entry._id }, { $set: { stage: "cancelled" } });
        await host.locator(".tile").first().waitFor({ state: "detached" });
        await shown(host, "Eventet är inställt.");
        await guest.locator(".tile").first().waitFor({ state: "detached" });
        assert((await api(second, other)).active && (await api(direct, "")).active);
        await click(second, "Lämna");
        await click(direct, "Lämna");
        log("cancellation closes only the corresponding room OK");
    } catch (err) {
        for (const p of pages) {
            log(
                JSON.stringify(
                    await p
                        .evaluate(() => ({
                            path: location.pathname.replace(/demo-[a-z0-9]+|[a-f0-9]{24}/g, "..."),
                            inputs: [...document.querySelectorAll("form [id]")]
                                .slice(0, 20)
                                .map((el) => el.id)
                                .filter((v) => /^[a-zA-Z]+$/.test(v)),
                            access: document.body.innerText.includes("Access Denied"),
                            hasMeeting: document.body.innerText.includes("Kamooni-video"),
                            detail: document.body.innerText.includes("Back to Events"),
                            hydrated: !!document.querySelector("a[href*='/dev/meeting?event=']"),
                            error: document.body.innerText.includes("Error"),
                            title: !!document.querySelector("#title"),
                            dialog: !!document.querySelector("[role=dialog]"),
                            publish: [...document.querySelectorAll("button")].some(
                                (el) => el.innerText === "Publicera" && !el.disabled,
                            ),
                        }))
                        .catch(() => ({})),
                ),
            );
        }
        throw err;
    } finally {
        for (const page of pages)
            await page
                .context()
                .close()
                .catch(() => {});
        await db.Events.deleteMany(own);
    }
}
