// Real client components on loopback with synthetic sessions and stubbed server actions.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const entry = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Provider, useAtomValue } from "jotai";
import { PasswordCreationCard } from "@/components/forms/signup/password-creation-card";
import { LoginForm } from "@/components/forms/login/login-form";
import { Authenticator } from "@/components/auth/authenticator";
import { ProfileMenu } from "@/components/layout/profile-menu";
import { IntroductionOnboardingCard, CommunityGuidelinesOnboardingCard } from "@/components/onboarding/resumable-onboarding-cards";
import { COMMUNITY_GUIDELINE_RULE_IDS } from "@/lib/community-guidelines";
import { authInfoAtom } from "@/lib/data/atoms";

const agreement = Object.fromEntries(COMMUNITY_GUIDELINE_RULE_IDS.map(id => [
    id, { accepted: true, acceptedAt: new Date("2026-01-01T00:00:00Z") },
]));
window.testAgreement = agreement;

function GuidelinesFixture() {
    const [acceptance, setAcceptance] = useState(location.search ? agreement : undefined);
    return <CommunityGuidelinesOnboardingCard profile={{ communityGuidelinesAcceptance: acceptance }}
        onUnsavedChange={() => {}} onSavingChange={() => {}} onSaved={() => setAcceptance(agreement)} />;
}

function App() {
    const [pathname, setPathname] = useState(location.pathname);
    window.testPath = setPathname;
    const { authStatus } = useAtomValue(authInfoAtom);
    return <>
        <Authenticator />
        <ProfileMenu />
        <output data-testid="auth-status">{authStatus}</output>
        {pathname === "/signup/continue" && <PasswordCreationCard />}
        {pathname === "/login" && <LoginForm />}
        {pathname === "/onboarding" && <button onClick={() => {
            history.pushState(null, "", "/circles/canary");
            setPathname("/circles/canary");
        }}>Finish onboarding</button>}
        {pathname === "/onboarding/introduction" && <IntroductionOnboardingCard profile={{}}
            onUnsavedChange={() => {}} onSavingChange={() => {}} onSaved={() => {}} />}
        {pathname === "/onboarding/guidelines" && <GuidelinesFixture />}
    </>;
}

createRoot(document.getElementById("root")).render(<Provider><App /></Provider>);
`;

const mocks = {
    "next/navigation": `
        const go = (method, url) => {
            history[method](null, "", url);
            window.testPath(location.pathname);
        };
        export const useRouter = () => ({
            replace: url => go("replaceState", url),
            push: url => go("pushState", url),
            refresh: () => {},
        });
        export const usePathname = () => location.pathname;
        export const useSearchParams = () => new URLSearchParams(location.search);`,
    "next/link": "export default props => <a {...props} />;",
    "next/image": "export default ({ src, alt }) => <img src={typeof src === 'string' ? src : src.src} alt={alt} />;",
    "next/dynamic": "export default () => () => null;",
    "@/components/forms/location-picker": "export default () => null;",
    "@/components/modules/home/actions": "export const updateCircleField = () => { throw Error('Unexpected upload'); };",
    "@/components/forms/signup/pending-actions":
        'export const completePendingRegistrationAction = () => fetch("/fixture/signup", { method: "POST" }).then(r => r.json());',
    "@/lib/push/client-push": "export const reconcilePushSubscriptionForAuthenticatedUser = async () => {};",
    "../modules/chat/chat-room-list-provider": "export const useChatRoomList = () => ({ unreadCounts: {} });",
    "@/components/ui/use-toast": "export const useToast = () => ({ toast: () => {} });",
    "@/app/onboarding/card-actions": `
        export const saveOnboardingIntroductionAction = async value => ({ success: true, value: value.trim() });
        export const acceptOnboardingCommunityGuidelinesAction = async () => ({ success: true, value: window.testAgreement });
        export const saveOnboardingLocationAction = () => { throw Error("Unexpected location save"); };`,
    "auth-check": 'export const checkAuth = () => fetch("/fixture/session").then(r => r.json());',
    "login-action": 'export const submitLoginFormAction = () => fetch("/fixture/login", { method: "POST" }).then(r => r.json());',
};

const bundle = await Bun.build({
    entrypoints: ["signup-browser-entry"],
    target: "browser",
    define: { "process.env": '{"NODE_ENV":"test","version":"signup-browser-test"}' },
    plugins: [{
        name: "isolated-signup-browser",
        setup(build) {
            build.onResolve({ filter: /^signup-browser-entry$/ }, () => ({ path: "entry", namespace: "fixture" }));
            build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
                contents: entry, loader: "tsx", resolveDir: appDir,
            }));
            build.onResolve({ filter: /.*/ }, ({ path, importer }) => {
                const key = path === "./actions" && importer.endsWith("/authenticator.tsx") ? "auth-check"
                    : path === "./actions" && importer.endsWith("/login-form.tsx") ? "login-action" : path;
                if (Object.hasOwn(mocks, key)) return { path: key, namespace: "mock" };
            });
            build.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
                contents: mocks[path], loader: "tsx", resolveDir: appDir,
            }));
            build.onLoad({ filter: /\.module\.css$/ }, () => ({ contents: "export default {};", loader: "js" }));
        },
    }],
});
assert.ok(bundle.success, bundle.logs.map(String).join("\n"));
const javascript = await bundle.outputs[0].text();
const user = { did: "synthetic-did", handle: "canary", name: "Test Canary", circleType: "user" };
const sessionCookie = { "Set-Cookie": "token=fixture-session; HttpOnly; Secure; SameSite=Lax; Path=/" };
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
        switch (new URL(request.url).pathname) {
            case "/bundle.js":
                return new Response(javascript, { headers: { "Content-Type": "text/javascript" } });
            case "/fixture/session":
                return Response.json(request.headers.get("Cookie")?.includes("token=fixture-session")
                    ? { authenticated: true, user } : { authenticated: false });
            case "/fixture/signup":
                assert.equal(request.method, "POST");
                return Response.json({ success: true, redirectTo: "/onboarding" }, { headers: sessionCookie });
            case "/fixture/login":
                assert.equal(request.method, "POST");
                return Response.json({ success: true, data: { user, redirectTo: "/circles/canary" } },
                    { headers: sessionCookie });
            case "/api/notifications/unread-count":
                return Response.json({ unreadCount: 0 });
            case "/images/default-user-picture.png":
                return new Response(null, { status: 404 });
            default:
                return new Response('<div id="root"></div><script type="module" src="/bundle.js"></script>',
                    { headers: { "Content-Type": "text/html" } });
        }
    },
});

const origin = `http://127.0.0.1:${server.port}`;
const localChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(localChrome) ? localChrome : undefined);
let browser;
const errors = [];
try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const page = await browser.newPage();
    page.on("pageerror", error => errors.push(error.stack || error.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    page.setDefaultTimeout(5000);
    const button = name => page.getByRole("button", { name, exact: true });
    const showProfileMenu = async () => {
        await button("View profile").waitFor();
        assert.equal(await button("Log in").count(), 0);
        assert.equal(await button("Sign up").count(), 0);
    };

    await page.goto(origin + "/signup/continue");
    await page.getByTestId("auth-status").filter({ hasText: /^unauthenticated$/ }).waitFor();
    await page.getByLabel("Password", { exact: true }).fill("synthetic-password");
    await page.getByLabel("Confirm password", { exact: true }).fill("synthetic-password");
    await page.locator("form button[type=submit]").click();
    await button("Finish onboarding").click();
    await page.waitForURL(origin + "/circles/canary");
    await showProfileMenu();

    await page.context().clearCookies();
    await page.goto(origin + "/circles/canary");
    await button("Sign up").click();
    await page.waitForURL(origin + "/signup?redirectTo=%2F");
    await page.goto(origin + "/circles/canary");
    await button("Log in").click();
    await page.waitForURL(origin + "/login");
    await page.getByPlaceholder("you@example.com").fill("canary@example.invalid");
    await page.getByPlaceholder("Enter your password").fill("synthetic-password");
    await button("Log in").click();
    await page.waitForURL(origin + "/circles/canary");
    await showProfileMenu();

    await page.goto(origin + "/onboarding/introduction");
    const intro = page.getByRole("textbox", { name: "Your introduction" });
    assert.equal(await button("Save introduction").isDisabled(), true);
    await intro.fill("A first introduction");
    await button("Save introduction").click();
    await button("Edit introduction").waitFor();
    assert.equal(await button("Save introduction").count(), 0);
    assert.equal(await intro.isEditable(), false);
    await button("Edit introduction").click();
    assert.equal(await button("Save introduction").isDisabled(), true);
    await intro.fill("   ");
    assert.equal(await button("Save introduction").isDisabled(), true);
    await intro.fill(" A first introduction ");
    assert.equal(await button("Save introduction").isDisabled(), true);
    await intro.fill("An updated introduction");
    await button("Save introduction").click();
    await button("Edit introduction").waitFor();
    assert.equal(await intro.inputValue(), "An updated introduction");

    await page.goto(origin + "/onboarding/guidelines");
    await page.getByRole("checkbox").click();
    await button("Accept Community Guidelines").click();
    await page.getByText("Thank you for joining Kamooni and agreeing to our Community Guidelines!", { exact: true }).waitFor();
    assert.equal(await page.getByText("Your Community Guidelines agreement is saved.").count(), 0);
    await page.goto(origin + "/onboarding/guidelines?returning=1");
    await page.getByText("Your Community Guidelines agreement is saved.", { exact: true }).waitFor();
    assert.equal(await button("Accept Community Guidelines").count(), 0);
    assert.deepEqual(errors, []);
    console.log("Signup handoff, ordinary login, visitor navigation and onboarding card browser checks passed");
} catch (error) {
    if (errors.length) throw new Error(errors.join("\n"), { cause: error });
    throw error;
} finally {
    await browser?.close();
    server.stop(true);
}
