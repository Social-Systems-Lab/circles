import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const origin = "http://localhost:3000";

function requireCheck(ok) {
    if (!ok) throw new Error("recovery browser check failed");
}

async function readInput() {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
        bytes += chunk.length;
        requireCheck(bytes <= 8192);
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readiness(expectedSha) {
    for (let attempt = 0; attempt < 30; attempt++) {
        const response = await fetch(origin + "/api/version", {
            redirect: "manual", signal: AbortSignal.timeout(2000),
        }).catch(() => null);
        if (response?.ok) {
            requireCheck((await response.json()).gitSha === expectedSha);
            return;
        }
        await delay(1000);
    }
    requireCheck(false);
}

function verifySession(token, jwt, did) {
    const parts = token.split(".");
    requireCheck(parts.length === 3);
    const [header, payload, signature] = parts;
    requireCheck(JSON.parse(Buffer.from(header, "base64url")).alg === "HS256");
    const expected = createHmac("sha256", jwt).update(header + "." + payload).digest();
    const supplied = Buffer.from(signature, "base64url");
    requireCheck(supplied.length === expected.length && timingSafeEqual(supplied, expected));
    const session = JSON.parse(Buffer.from(payload, "base64url"));
    requireCheck(session.userDid === did && session.exp > Date.now() / 1000);
}

async function verifyAttachment(path, cookie) {
    const url = origin + path;
    const anonymous = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8000) });
    await anonymous.body?.cancel();
    requireCheck([401, 403, 404].includes(anonymous.status));
    const authenticated = await fetch(url, {
        headers: { cookie, range: "bytes=0-31" }, redirect: "manual", signal: AbortSignal.timeout(8000),
    });
    const reader = authenticated.body?.getReader();
    try {
        requireCheck([200, 206].includes(authenticated.status) && reader);
        // Some intentional private attachments are HTML and served as downloads.
        const type = authenticated.headers.get("content-type") || "";
        const disposition = authenticated.headers.get("content-disposition") || "";
        requireCheck(!type.startsWith("text/html") || disposition.startsWith("attachment"));
        const first = await reader.read();
        requireCheck(!first.done && first.value.length > 0);
    } finally {
        await reader?.cancel();
    }
}

async function main() {
    const fixture = await readInput();
    await readiness(fixture.app_sha);
    const browser = await chromium.launch();
    try {
        const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
        await context.route("**/*", (route) => {
            const request = new URL(route.request().url());
            const blocked = request.pathname.startsWith("/api/cron/") || request.pathname.includes("webhook");
            return request.origin === origin && !blocked ? route.continue() : route.abort();
        });
        const page = await context.newPage();
        await page.goto(origin + "/login", { waitUntil: "domcontentloaded" });
        await page.locator('input[name="email"]').fill(fixture.account_email);
        await page.locator('input[name="password"]').fill(fixture.password);
        await page.locator('button[type="submit"]').click();
        let token;
        for (let attempt = 0; attempt < 20 && !token; attempt++) {
            token = (await context.cookies(origin)).find((cookie) => cookie.name === "token")?.value;
            if (!token) await delay(500);
        }
        requireCheck(token);
        verifySession(token, fixture.jwt, fixture.account_did);
        const chat = "/chat/" + fixture.chat_id;
        const response = await page.goto(origin + chat + "?message=" + fixture.message_id, {
            waitUntil: "domcontentloaded",
        });
        requireCheck(response?.ok() && new URL(page.url()).pathname === chat);
        await page.locator('[data-message-id="' + fixture.message_id + '"]').first()
            .waitFor({ state: "visible", timeout: 15000 });
        await verifyAttachment(fixture.attachment_path, "token=" + token);
    } finally {
        await browser.close();
    }
    console.log("OPS01_FUNCTIONAL_PASS");
}

main().catch(() => {
    console.error("Isolated browser verification failed.");
    process.exitCode = 1;
});
