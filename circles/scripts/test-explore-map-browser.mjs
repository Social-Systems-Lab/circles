// Exercises the real Explore category controls and marker overlay on loopback.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { buildPublicMapCircleDto } from "../src/lib/data/client-circle-dto";
import { isServerDerivedMapVisibleCircle, markMapEligiblePersonalProfile } from "../src/lib/map-visibility";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const publicLocation = { precision: 4, lngLat: { lng: 21, lat: 20 } };
const eligiblePerson = {
    _id: "fixture-person",
    circleType: "user",
    name: "Fixture person",
    handle: "fixture-person",
    isEmailVerified: true,
    accountStatus: "active",
    picture: { url: "/images/fixture-person.png" },
    location: publicLocation,
};
const publicCircles = [
    eligiblePerson,
    {
        ...eligiblePerson,
        _id: "fixture-coarse",
        name: "Fixture coarse location",
        location: { ...publicLocation, precision: 2 },
    },
    { ...eligiblePerson, _id: "fixture-unverified", name: "Fixture unverified person", isEmailVerified: false },
    { _id: "fixture-circle", name: "Fixture circle", circleType: "circle", location: publicLocation },
]
    .filter(isServerDerivedMapVisibleCircle)
    .map(markMapEligiblePersonalProfile)
    .map(buildPublicMapCircleDto);
const mapEvents = [
    { _id: "fixture-event", title: "Fixture event", startAt: "2027-01-01T12:00:00Z", location: publicLocation },
];

const entry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { Provider } from "jotai";
    import ContentDisplayWrapper from "@/components/utils/content-display-wrapper";
    import MapExplorer from "@/components/modules/circles/map-explorer";
    const circles = await fetch("/fixture/circles").then(response => response.json());
    createRoot(document.getElementById("root")).render(
        <Provider>
            <ContentDisplayWrapper content={circles}>
                <MapExplorer allDiscoverableCircles={circles} mapboxKey="fixture" />
            </ContentDisplayWrapper>
        </Provider>,
    );
`;

const mocks = {
    "next/navigation": `
        const params = new URLSearchParams(location.search);
        const router = { push() {}, replace() {} };
        export const usePathname = () => "/explore";
        export const useRouter = () => router;
        export const useSearchParams = () => params;
    `,
    "./circle-picture": "export const CirclePicture = () => null;",
    "./swipe-actions": "export const completeSwipeOnboardingAction = () => { throw Error('Unexpected swipe'); };",
    "../search/actions": "export const searchContentAction = () => { throw Error('Unexpected search'); };",
    "./map-explorer-actions":
        'export const getOpenEventsForMapAction = () => fetch("/fixture/events").then(response => response.json());',
    "../forms/location-picker": "export const precisionLevels = [];",
    "../search/SdgPanel": "export const SdgPanel = () => null;",
    "mapbox-gl": `
        class Map {
            constructor({ container, style }) {
                this.container = container;
                this.container.style.height = "450px";
                this.setStyle(style);
            }
            on(event, callback) {
                if (event === "style.load") queueMicrotask(callback);
            }
            setStyle(style) { this.container.dataset.fixtureMapStyle = style; }
            setProjection() {}
            getProjection() { return { name: "globe" }; }
            getLayer() { return null; }
            getCenter() { return { lng: 20, lat: 20 }; }
            getZoom() { return 2.2; }
            project({ lng, lat }) { return { x: 100 + lng, y: 100 + lat }; }
            resize() {}
            flyTo() {}
        }
        export default { Map };
    `,
};
for (const path of [
    "next/image",
    "./circle-swipe-card",
    "@/components/layout/content-preview",
    "../layout/content-preview",
    "@/components/layout/activity-panel",
    "@/components/modules/events/mobile-events-panel",
    "@/components/ui/resizing-drawer",
    "../onboarding/onboarding",
    "../search/sdg-filter",
]) {
    mocks[path] = "export default () => null;";
}

const bundle = await Bun.build({
    entrypoints: ["explore-map-browser-fixture"],
    target: "browser",
    define: { "process.env": '{"NODE_ENV":"test","version":"explore-map-browser-test"}' },
    plugins: [
        {
            name: "isolated-explore-map",
            setup(build) {
                build.onResolve({ filter: /^explore-map-browser-fixture$/ }, () => ({
                    path: "entry",
                    namespace: "fixture",
                }));
                build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
                    contents: entry,
                    loader: "tsx",
                    resolveDir: appDir,
                }));
                build.onResolve({ filter: /.*/ }, ({ path }) =>
                    Object.hasOwn(mocks, path) ? { path, namespace: "mock" } : undefined,
                );
                build.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
                    contents: mocks[path],
                    loader: "tsx",
                    resolveDir: appDir,
                }));
            },
        },
    ],
});
assert.ok(bundle.success);
const js = await bundle.outputs[0].text();
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
        switch (new URL(request.url).pathname) {
            case "/explore":
                return new Response(
                    '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/bundle.js"></script>',
                    { headers: { "Content-Type": "text/html" } },
                );
            case "/bundle.js":
                return new Response(js, { headers: { "Content-Type": "text/javascript" } });
            case "/fixture/circles":
                return Response.json(publicCircles);
            case "/fixture/events":
                return Response.json(mapEvents);
            default:
                return new Response(null, { status: 404 });
        }
    },
});

const origin = `http://127.0.0.1:${server.port}`;
const localChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(localChrome) ? localChrome : undefined);
let browser;
try {
    browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ["--disable-background-networking", "--disable-component-update"],
    });

    for (const [preference, style] of [
        ["natural", "satellite-streets-v12"],
        ["classic", "streets-v12"],
    ]) {
        const page = await browser.newPage({ viewport: { width: 1360, height: 850 } });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.setDefaultTimeout(5000);
        await page.route("**/*", (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        );
        await page.addInitScript((style) => localStorage.setItem("kamooni.mapStylePreference", style), preference);
        await page.goto(`${origin}/explore`);
        await page.locator(`.map-container[data-fixture-map-style="mapbox://styles/mapbox/${style}"]`).waitFor();

        const filter = (category) => page.getByLabel(`Filter by ${category}`, { exact: true });
        const marker = (title) => page.locator(`[aria-hidden="true"] [title="${title}"]`);
        const person = marker("Fixture person");
        const circle = marker("Fixture circle");
        const event = marker("Fixture event");
        const assertProtectedMarkersAbsent = async () => {
            assert.equal(await marker("Fixture coarse location").count(), 0);
            assert.equal(await marker("Fixture unverified person").count(), 0);
        };
        const select = async (category) => {
            await filter(category).evaluate((button) => button.click());
            await page.waitForFunction(
                (category) => document.querySelector(`[aria-label="Filter by ${category}"]`)?.dataset.state === "on",
                category,
            );
        };

        await circle.waitFor();
        await event.waitFor();
        assert.match(await filter("people").innerText(), /people\s*2/i);
        await select("people");
        await circle.waitFor({ state: "detached" });
        await person.waitFor();
        assert.equal(await person.count(), 1);
        await assertProtectedMarkersAbsent();

        await select("circles");
        await person.waitFor({ state: "detached" });
        await circle.waitFor();
        await assertProtectedMarkersAbsent();

        await select("events");
        await circle.waitFor({ state: "detached" });
        await event.waitFor();
        await assertProtectedMarkersAbsent();

        await select("people");
        await person.waitFor();
        assert.equal(await person.count(), 1);
        await assertProtectedMarkersAbsent();
        assert.deepEqual(errors, []);
        console.log(`Explore category markers and location privacy passed in ${preference} mode`);
        await page.close();
    }
} finally {
    if (browser) await browser.close();
    server.stop(true);
}
