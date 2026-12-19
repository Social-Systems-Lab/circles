import assert from "node:assert/strict";

export async function verifySettings({ a, db, open, click, url }) {
    assert.equal(url, "http://localhost:3214/");
    const page = await open(false, a.cookie);
    const base = url + "circles/" + a.handle;
    const settings = base + "/settings/pages";
    const shortcut = url + "dev/meeting/events";
    const errors = [];
    function checkError(message) {
        if (/hydrat|server rendered|didn't match/i.test(message)) errors.push("hydration");
    }
    page.on("pageerror", (e) => checkError(e.message));
    page.on("console", (msg) => {
        if (msg.type() === "error") checkError(msg.text());
    });
    const go = (path) => page.goto(path, { waitUntil: "domcontentloaded", timeout: 150000 });
    const toggle = page.locator("form").getByText("Events", { exact: true }).locator("..").getByRole("switch");
    const repository = process.argv.includes("--repository");
    try {
        if (repository) await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "repository" } });
        const response = await go(settings);
        const html = await response.text();
        const account = page.getByRole("link", { name: "Account Settings", exact: true });
        await account.waitFor();
        if (repository) await page.getByRole("switch", { name: "Repository", exact: true }).waitFor();
        const serverAccount = html.includes('href="/circles/' + a.handle + '/settings/subscription"');
        console.log(
            "Settings: server account=" + serverAccount + " hydrated account=true hydration errors=" + errors.length,
        );
        assert.ok(serverAccount);
        assert.equal(await account.getAttribute("href"), new URL(base).pathname + "/settings/subscription");
        await page.getByRole("link", { name: "General", exact: true }).waitFor();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload({ waitUntil: "load", timeout: 120000 });
        await account.waitFor();
        await toggle.waitFor();
        assert.equal(await toggle.getAttribute("aria-checked"), "false");
        if (process.argv.includes("--from-meeting")) {
            await page.setViewportSize({ width: 1360, height: 840 });
            await go(url + "dev/meeting");
            await page.getByRole("link", { name: "Planera ett event" }).click();
        } else {
            await go(shortcut);
        }
        await page.waitForURL(settings + "?from=meeting");
        await page.getByRole("heading", { name: "Planera ett event", exact: true }).waitFor();
        if (repository) assert.equal(await page.locator('form [role="switch"]').count(), 1);
        await toggle.waitFor();
        assert.equal(await toggle.getAttribute("aria-checked"), "false");
        console.log("Settings: direct load, mobile reload and disabled module OK");
        await page.waitForLoadState("load");
        const save = page.getByRole("button", { name: "Spara och fortsätt", exact: true });
        assert.ok(await save.isDisabled());
        await toggle.click();
        await page.locator('form [role="switch"][aria-checked="true"]').waitFor({ timeout: 5000 });
        assert.equal(await toggle.getAttribute("aria-checked"), "true");
        await click(page, "Spara och fortsätt");
        await page.waitForURL(base + "/events/create", { waitUntil: "commit", timeout: 90000 });
        await page.locator("#title").waitFor();
        if (repository) {
            const profile = await db.Circles.findOne(a.owned, { projection: { enabledModules: 1 } });
            assert.ok(profile.enabledModules.includes("repository"));
            console.log("Settings: Repository preserved when enabling Events");
        }
        assert.ok(
            (await db.Circles.findOne(a.owned, { projection: { enabledModules: 1 } })).enabledModules.includes(
                "events",
            ),
        );
        await go(shortcut);
        await page.waitForURL(base + "/events/create", { waitUntil: "commit" });
        await page.locator("#title").waitFor();
        assert.deepEqual(errors, []);
        console.log("Settings: save, create and repeat shortcut, no hydration errors OK");
    } finally {
        await page.context().close();
    }
}
