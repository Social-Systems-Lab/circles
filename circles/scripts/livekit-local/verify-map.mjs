import assert from "node:assert/strict";
export async function verifyMap({ open, click, shown, captures, media, checkHost, below, url }) {
    const shot = async (page, file) => {
        if (page && process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + "/" + file + ".png" });
    };
    let host, guest;
    try {
        host = await open(true);
        await host.locator("canvas.mapboxgl-canvas").waitFor();
        await click(host, "Kopiera länk");
        assert.equal(await host.evaluate(() => navigator.clipboard.readText()), url + "dev/meeting");
        await click(host, "Var värd");
        await click(host, "Starta som värd");
        await shown(host, below);
        assert.equal(await captures(host), 0);
        assert.equal(await host.locator("[data-meeting-pin]").count(), 0);
        await click(host, "Visa mig på kartan");
        await host.locator(".map-person").waitFor();
        await click(host, "Kamera av");
        await shown(host, "Kamera på");
        await click(host, "Mikrofon av");
        await shown(host, "Mikrofon på");
        await host.locator(".map-person.talking").waitFor();
        await checkHost(host, []);
        console.log("App host & Mapbox OK");
        guest = await open();
        await guest.locator(".meeting-entry").waitFor();
        assert.equal(await guest.locator(".map-person,.tile,[data-marker-face]").count(), 0);
        await guest.waitForTimeout(2800);
        await shot(guest, "explore");
        await click(guest, "Öppna kartmötet");
        await guest.getByRole("dialog").getByRole("button", { name: "Titta anonymt" }).click();
        await shown(guest, "Du tittar anonymt");
        await media(guest);
        const { permission, metadata, identity, sid, name, attributes } = guest.info;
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
        await guest.waitForFunction(() => document.querySelector(".map-person.talking video")?.currentTime > 0.1);
        assert.equal(await guest.locator(".map-person").count(), 1);
        assert.equal(await guest.locator(".meeting-entry,.pin-action,[data-marker-face]").count(), 0);
        assert.equal(await guest.locator("audio").count(), 1);
        await checkHost(host, [identity, sid]);
        await click(guest, "Visa profil för Alex");
        await shown(guest, "Solgläntan");
        await guest.keyboard.press("Escape");
        await click(guest, "Delta");
        await shown(guest, "Syns som Kim");
        await click(guest, "Avbryt");
        await checkHost(host, [identity, sid]);
        assert.equal(await captures(guest), 0);
        console.log("Meeting discovery, anonymous entry, live pin & profile, SDK privacy & preview OK");
        await click(guest, "Delta");
        await click(guest, "Bekräfta och delta");
        await shown(guest, "Kamera av");
        await shown(guest, "Mikrofon av");
        await host.waitForFunction(() => document.querySelectorAll(".tile").length === 2);
        assert.notEqual(guest.info.identity, identity);
        assert.equal(await captures(guest), 0);
        assert.equal(await host.locator(".map-person").count(), 1);
        await click(guest, "Visa mig på kartan");
        const kim = host.getByRole("button", { name: "Visa profil för Kim" });
        await kim.waitFor();
        await guest.context().grantPermissions(["camera", "microphone"], { origin: url });
        await click(host, "Mikrofon på");
        await click(guest, "Mikrofon av");
        await click(guest, "Kamera av");
        await media(host);
        await host.waitForFunction(
            () => document.querySelector('.map-person.talking[aria-label$="Kim"] video')?.currentTime > 0.1,
        );
        assert.equal(await host.locator(".map-person.talking").count(), 1);
        await shot(host, "video");
        await click(host, "Kamera på");
        await click(guest, "Kamera på");
        await host.waitForFunction(() => document.querySelectorAll(".map-person video").length === 0);
        await host.locator('.map-person.talking[aria-label$="Kim"]').waitFor();
        await shot(host, "meeting");
        await guest.setViewportSize({ width: 390, height: 844 });
        await guest.waitForTimeout(1200);
        assert(await guest.evaluate(() => document.documentElement.scrollWidth === innerWidth));
        await shot(guest, "mobile");
        await kim.click();
        await shown(host, "Månbukten");
        await click(guest, "Dölj mig på kartan");
        await kim.waitFor({ state: "detached" });
        await host.getByRole("dialog").waitFor({ state: "hidden" });
        await click(guest, "Video");
        await click(guest, "Karta");
        await click(guest, "Lämna");
        await guest.locator(".meeting-entry").waitFor();
        assert.equal(await guest.locator(".map-person,.tile").count(), 0);
        await click(host, "Lämna");
        await shown(host, "Var värd");
        await guest.locator(".meeting-entry").waitFor({ state: "detached" });
        console.log("Opt-in, two-way tracks, active speaker, opt-out, mobile and exit to discovery OK");
    } catch (error) {
        for (const [key, page] of Object.entries({ host, guest }))
            if (page) {
                console.log(key, (await page.locator("body").innerText()).slice(0, 600));
                await shot(page, key + "-error");
            }
        throw error;
    }
}
