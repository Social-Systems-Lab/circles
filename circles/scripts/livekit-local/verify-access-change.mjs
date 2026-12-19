import assert from "node:assert/strict";

export async function verifyAccessChange({ a, db, open, url }) {
    assert.equal(url, "http://localhost:3214/");
    const page = await open(false, a.cookie);
    const target = url + "circles/" + a.handle + "/events";
    const unexpected = [];
    let denied = false;
    try {
        await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "events" } });
        page.on("pageerror", (error) => {
            if (error.message.includes("An unexpected response was received from the server")) {
                unexpected.push(true);
                console.log("Action: reproduced unexpected response");
            }
        });
        page.on("response", (response) => {
            if (!denied || !response.request().headers()["next-action"]) return;
            console.log(
                "Action: POST " +
                    response.status() +
                    " " +
                    (response.headers()["content-type"] ?? "no-type").split(";")[0] +
                    " redirect=" +
                    !!response.headers()["x-action-redirect"],
            );
        });
        const hydrated = page.waitForResponse(
            (r) => r.url() === target && r.request().headers()["next-action"] && r.ok(),
            { timeout: 140000 },
        );
        await page.goto(target, { waitUntil: "load", timeout: 140000 });
        await hydrated;
        const toggle = page.locator("#includeCreated");
        await toggle.waitFor();
        await db.Circles.updateOne(a.owned, { $pull: { enabledModules: "events" } });
        denied = true;
        console.log("Action: module disabled after load");
        await toggle.click();
        await page.locator("[data-event-load-error]").waitFor({ timeout: 60000 });
        assert.equal(unexpected.length, 0);
        assert.equal(await page.locator("#includeCreated").count(), 0);
        await db.Circles.updateOne(a.owned, { $addToSet: { enabledModules: "events" } });
        denied = false;
        await page.getByRole("button", { name: "Försök igen" }).click();
        await toggle.waitFor();
        console.log("Action: denied, no stale events, notice OK");
    } finally {
        await page.context().close();
    }
}
