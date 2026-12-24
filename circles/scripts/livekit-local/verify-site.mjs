import assert from "node:assert/strict";
export async function verifyMap({ open, click, shown, captures, media, checkHost, below, url }) {
    const shot = async (page, file) => {
        if (page && process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + "/" + file + ".png" });
    };
    let host, guest;
    async function keepCall(page) {
        await media(page);
        const snapshot = await page.evaluate(() => {
            window.originalCall = {
                peer: window.pcs.find((p) => p.connectionState === "connected"),
                audio: document.querySelector(".participants audio"),
            };
            return window.originalCall.audio.currentTime;
        });
        const { sid } = page.info;
        const joins = page.joins;
        return async () => {
            assert.equal(page.joins, joins);
            assert.equal(page.info.sid, sid);
            await page.waitForFunction((time) => {
                const { peer, audio } = window.originalCall;
                return (
                    peer.connectionState === "connected" &&
                    audio === document.querySelector(".participants audio") &&
                    audio.currentTime > time + 0.2 &&
                    !audio.paused
                );
            }, snapshot);
            const stats = () =>
                page.evaluate(async () =>
                    [...(await window.originalCall.peer.getStats()).values()]
                        .filter((s) => s.type === "inbound-rtp")
                        .reduce(
                            (totals, s) => [totals[0] + (s.framesDecoded || 0), totals[1] + (s.totalAudioEnergy || 0)],
                            [0, 0],
                        ),
                );
            const a = await stats();
            await page.waitForTimeout(1400);
            const b = await stats();
            assert(b[0] > a[0] && b[1] > a[1], "video or audio stalled: " + a + " => " + b);
        };
    }
    const explore = async (page) => {
        await page.getByRole("link", { name: "Explore", exact: true }).click();
        await page.waitForURL(url + "explore");
        await page.locator(".call-dock").waitFor();
        await page.locator("canvas.mapboxgl-canvas").waitFor();
        assert.equal(await page.locator(".live-pin,.meeting-entry").count(), 0);
    };
    const profile = async (page, name, place) => {
        const pin = page.locator(".live-pin").getByRole("button", { name, exact: true });
        await pin.hover();
        await page.locator(".map-marker-preview-popup").getByText(name, { exact: true }).waitFor();
        await shot(page, "hover");
        await pin.click();
        await page.locator("[data-meeting-preview]").getByText(place, { exact: true }).waitFor();
        await page.waitForTimeout(600);
        await shot(page, "profile");
    };
    try {
        host = await open(true);
        await host.locator("canvas.mapboxgl-canvas").waitFor();
        await click(host, "Copy link");
        assert.equal(await host.evaluate(() => navigator.clipboard.readText()), url + "dev/meeting");
        await click(host, "Start meeting");
        await click(host, "Start as host");
        await shown(host, below);
        assert.equal(await captures(host), 0);
        await click(host, "Show on map");
        await host.locator(".live-pin [data-marker-face]").waitFor();
        await click(host, "Camera off");
        await shown(host, "Camera on");
        await click(host, "Mic off");
        await host.locator(".live-pin.talking video").waitFor();
        await checkHost(host, []);
        guest = await open();
        await click(guest, "Open map meeting");
        await guest.getByRole("dialog").getByRole("button", { name: "Watch anonymously" }).click();
        await shown(guest, "Watching anonymously");
        const { identity, sid, permission, name, metadata, attributes } = guest.info;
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
        await guest.waitForFunction(() => document.querySelector(".live-pin.talking video")?.currentTime > 0.1);
        assert.equal(await guest.locator(".live-pin").count(), 1);
        assert.equal(await guest.locator(".pin-action").count(), 0);
        await checkHost(host, [identity, sid]);
        const sameObserver = await keepCall(guest);
        await explore(guest);
        await sameObserver();
        await shot(guest, "observer");
        await click(guest, "Back to meeting");
        await guest.waitForURL(url + "dev/meeting");
        await sameObserver();
        await checkHost(host, [identity, sid]);
        await click(guest, "Join meeting");
        await shown(guest, "Joining as Kim");
        await click(guest, "Cancel");
        await checkHost(host, [identity, sid]);
        assert.equal(await captures(guest), 0);
        console.log(
            "Anonymous observer, same connection and increasing decoded frames and audio energy through Explore and back OK",
        );
        await click(guest, "Join meeting");
        await click(guest, "Confirm and join");
        await shown(guest, "Camera off");
        await shown(guest, "Mic off");
        assert.equal(await captures(guest), 0);
        assert.notEqual(guest.info.identity, identity);
        assert.equal(await host.locator(".live-pin").count(), 1);
        await click(guest, "Show on map");
        await guest.context().grantPermissions(["camera", "microphone"], { origin: url });
        await click(guest, "Camera off");
        await shown(guest, "Camera on");
        await click(guest, "Mic off");
        await host.waitForFunction(
            () => document.querySelector('.live-pin [aria-label="Kim"] video')?.currentTime > 0.1,
        );
        const sameHost = await keepCall(host);
        await explore(host);
        await sameHost();
        await shot(host, "dock");
        for (const [item, panel] of [
            ["Feed", "activity"],
            ["Events", "events"],
        ]) {
            await host.locator("nav").getByText(item, { exact: true }).click();
            await host.waitForURL((u) => u.searchParams.get("panel") === panel);
            await host.getByRole("button", { name: "Close panel", exact: true }).waitFor();
            await sameHost();
        }
        await host.getByRole("link", { name: "Bookmarks", exact: true }).click();
        await host.waitForURL(url + "bookmarks");
        await shown(host, "You need to be logged in to view your saved profiles.");
        await sameHost();
        await click(host, "Back to meeting");
        await host.waitForURL(url + "dev/meeting");
        await click(host, "Video");
        await host.waitForURL(url + "dev/meeting");
        await host.locator(".call-sidebar.wide").waitFor();
        await sameHost();
        await shot(host, "grid");
        await click(host, "Map");
        await sameHost();
        console.log(
            "Same host session, audio element and live tracks across Explore, protected bookmarks, grid and meeting map OK",
        );
        await click(host, "Mic on");
        await host.locator('.live-pin.talking [aria-label="Kim"]').waitFor();
        assert.equal(await host.locator(".live-pin.talking").count(), 1);
        await click(host, "Camera on");
        await click(guest, "Camera on");
        await host.waitForFunction(() => !document.querySelector(".live-pin video"));
        await host.waitForTimeout(1300);
        await shot(host, "meeting");
        await profile(host, "Kim", "Månbukten");
        await host.getByRole("button", { name: "Leave", exact: true }).click({ trial: true });
        await click(guest, "Hide from map");
        await host.locator("[data-meeting-preview]").waitFor({ state: "detached" });
        assert.equal(await host.locator(".live-pin").count(), 1);
        await guest.setViewportSize({ width: 390, height: 844 });
        await guest.waitForTimeout(900);
        await shot(guest, "mobile");
        await guest.locator(".live-pin").getByRole("button", { name: "Alex", exact: true }).click();
        await guest.locator("[data-meeting-preview]").getByText("Solgläntan").waitFor();
        await click(guest, "Close profile");
        await guest.locator("[data-meeting-preview]").waitFor({ state: "detached" });
        await explore(guest);
        await shot(guest, "mobile-dock");
        await click(guest, "Leave");
        await guest.locator(".call-dock").waitFor({ state: "detached" });
        await host.waitForFunction(() => document.querySelectorAll(".tile").length === 1);
        await click(host, "Leave");
        await shown(host, "Start meeting");
        console.log("Profile marker, speaking, hover, right panel, withdrawal, mobile navigation and leave OK");
    } catch (error) {
        for (const [key, page] of Object.entries({ host, guest }))
            if (page) {
                console.log(key, (await page.locator("body").innerText()).slice(0, 600));
                await shot(page, key + "-error");
            }
        throw error;
    }
}
