// Uses only the real Repository UI, in-memory action stubs, and a temporary loopback HTTP listener.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import postcss from "postcss";
import tailwind from "tailwindcss";
import tailwindConfig from "../tailwind.config.ts";

const app = fileURLToPath(new URL("../", import.meta.url));
const components = app + "src/components/";
const actionPath = "@/app/circles/[handle]/repository/actions";
const fixture = `
const id = (number) => number.toString(16).padStart(24, "0");
const now = new Date();
const success = (result) => ({ ok: true, result });
const category = { id: id(900), name: "Guides" };
const picture = {
    id: id(1), title: "Garden photo", originalFilename: "garden-photo.png", size: 12400, categoryId: null,
    contentType: "image/png", downloadUrl: "/private-media/" + id(1), createdAt: now, updatedAt: now,
};
let documents = [
    picture,
    ...Array.from({ length: 28 }, (_, i) => ({
        ...picture, id: id(i + 2), title: "Field note " + (i + 1), originalFilename: "field-note-" + (i + 1) + ".txt",
        contentType: "text/plain", categoryId: category.id, downloadUrl: "/private-media/" + id(i + 2), size: 8400 + i,
    })),
];
let categories = [category];
let recycled = [];
let nextId = 1100;
let causeListError = true;
const state = { usageCalls: 0 };
window.repositoryFixture = state;

export async function listRepositoryDocuments(_circle, query = {}) {
    for (const item of await (await fetch("/fixture-uploads")).json()) {
        documents.unshift({ ...picture, ...item, originalFilename: item.name, contentType: "text/plain",
            downloadUrl: "/private-media/" + item.id });
    }
    if (query.search === "simulate error" && causeListError) {
        causeListError = false;
        return { ok: false, message: "Synthetic list failure." };
    }
    const { search = "", categoryId, offset = 0, sort = "newest" } = query;
    const rows = documents.filter((doc) => (categoryId === undefined || doc.categoryId === categoryId)
        && (doc.title + " " + doc.originalFilename).toLowerCase().includes(search.toLowerCase()));
    if (sort === "title") rows.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === "oldest") rows.reverse();
    return success({ documents: rows.slice(offset, offset + 25), hasMore: rows.length > offset + 25 });
}
export async function listRepositoryCategories() {
    return success({ categories: [...categories], hasMore: false });
}
export async function createRepositoryCategory(_circle, name) {
    const item = { id: id(nextId++), name };
    categories.push(item);
    return success(item);
}
export async function renameRepositoryCategory(_circle, id, name) {
    const item = { id, name };
    categories = categories.map((cat) => cat.id === id ? item : cat);
    return success(item);
}
export async function deleteRepositoryCategory(_circle, id) {
    categories = categories.filter((cat) => cat.id !== id);
    documents = documents.map((doc) => doc.categoryId === id ? { ...doc, categoryId: null } : doc);
    return success(null);
}
export async function editRepositoryDocument(_circle, id, changes) {
    documents = documents.map((doc) => doc.id === id ? { ...doc, ...changes } : doc);
    return success(documents.find((doc) => doc.id === id));
}
export async function getRepositoryStorageUsage() {
    state.usageCalls++;
    const activeBytes = 11000000 + documents.reduce((sum, doc) => sum + doc.size, 0);
    const recycledBytes = recycled.reduce((sum, doc) => sum + doc.size, 0);
    return success({ activeBytes, recycledBytes, reservedBytes: 0, allowanceBytes: 104857600,
        availableBytes: 104857600 - activeBytes - recycledBytes });
}
export async function listRecycledRepositoryDocuments() {
    return success({ documents: recycled.map(({ id, title, size, recycledAt, purgeAfter, cleanupPending }) =>
        ({ id, title, size, recycledAt, purgeAfter, cleanupPending })), hasMore: false, pendingAccounting: false });
}
export async function recycleRepositoryDocument(_circle, id) {
    const item = documents.find((doc) => doc.id === id);
    documents = documents.filter((doc) => doc.id !== id);
    recycled.push({ ...item, recycledAt: now, purgeAfter: new Date(now.getTime() + 30 * 86400000) });
    return success(null);
}
export async function restoreRepositoryDocument(_circle, id) {
    const item = recycled.find((doc) => doc.id === id);
    recycled = recycled.filter((doc) => doc.id !== id);
    documents.unshift(item);
    return success(null);
}
export async function permanentlyDeleteRepositoryDocument(_circle, id) {
    const row = recycled.find((doc) => doc.id === id);
    if (!row.cleanupPending) {
        row.cleanupPending = true;
        return success({ status: "pending" });
    }
    recycled = recycled.filter((doc) => doc.id !== id);
    return success({ status: "deleted" });
}
export async function reconcileRepositoryUploads() {
    return success({ expired: 0, recovered: 0, remaining: 0 });
}
`;
const entry = `
import { createRoot } from "react-dom/client";
import { RepositoryLibrary } from "@/components/modules/repository/repository-library";
import { Toaster } from "@/components/ui/toaster";
import { listRepositoryDocuments, listRepositoryCategories, getRepositoryStorageUsage } from "@/app/circles/[handle]/repository/actions";
let role = "admin";
let version = 0;
const root = createRoot(document.getElementById("root"));
async function render() {
    const canReview = role === "admin";
    const [documents, categories, usage] = await Promise.all([
        listRepositoryDocuments("circle"), listRepositoryCategories("circle"), canReview && getRepositoryStorageUsage("circle"),
    ]);
    root.render(<>
        <div className="border-b bg-muted px-4 py-2 text-sm">
            <label>Fixture role <select className="ml-2 rounded border bg-background p-1" value={role}
                onChange={(event) => { role = event.target.value; void render(); }}>
                <option value="admin">Administrator</option><option value="moderator">Moderator</option><option value="member">Member</option>
            </select></label>
        </div>
        <RepositoryLibrary key={++version} circleId="000000000000000000000001" initialDocuments={documents} initialCategories={categories}
            initialUsage={usage || undefined} permissions={{ canReview, canManage: role !== "member", canRecycle: canReview }} />
        <Toaster />
    </>);
}
void render();
`;
const scripts = { "repository-entry": entry, [actionPath]: fixture };
const bundle = await Bun.build({
    entrypoints: ["repository-entry"],
    target: "browser",
    env: "disable",
    plugins: [
        {
            name: "synthetic-repository",
            setup(build) {
                build.onResolve({ filter: /^(repository-entry|@\/app\/circles\/)/ }, ({ path }) =>
                    path in scripts ? { path, namespace: "synthetic-repository" } : undefined,
                );
                build.onLoad({ filter: /.*/, namespace: "synthetic-repository" }, ({ path }) => ({
                    contents: scripts[path],
                    loader: "tsx",
                    resolveDir: app,
                }));
            },
        },
    ],
});
assert.equal(bundle.success, true, bundle.logs.map(String).join("\n"));
const cssFile = app + "src/app/globals.css";
const { css } = await postcss([
    tailwind({
        ...tailwindConfig,
        // Compile only the UI under test and shared primitives.
        content: [components + "modules/repository/*.{ts,tsx}", components + "ui/*.{ts,tsx}"],
    }),
]).process(await Bun.file(cssFile).text(), { from: cssFile });
const js = await bundle.outputs[0].text();
const png = new Uint8Array(
    Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pV8AAAAASUVORK5CYII=",
        "base64",
    ),
);
const uploads = [];
const pending = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
        const headers = { "Cache-Control": "no-store" };
        const path = new URL(request.url).pathname;
        if (path === "/api/repository/000000000000000000000001/upload" && request.method === "POST") {
            const data = await request.formData();
            const file = data.get("file");
            const attempt = {
                name: file.name, size: file.size, title: data.get("title"), requestId: data.get("requestId"),
                description: data.get("description"), categoryId: data.get("categoryId"),
            };
            uploads.push(attempt);
            if (attempt.name === "retry.txt" && uploads.filter((item) => item.name === attempt.name).length === 1) {
                return Response.json({ ok: false, message: "Repository unavailable." }, { status: 404 });
            }
            const id = (2000 + uploads.length).toString(16).padStart(24, "0");
            pending.push({ id, ...attempt });
            return Response.json({ ok: true, result: { id } });
        }
        if (path === "/fixture-uploads") return Response.json(pending.splice(0), { headers });
        if (path === "/bundle.js")
            return new Response(js, { headers: { ...headers, "Content-Type": "text/javascript" } });
        if (path === "/styles.css") return new Response(css, { headers: { ...headers, "Content-Type": "text/css" } });
        if (path === "/private-media/" + "1".padStart(24, "0")) {
            return new Response(png, { headers: { ...headers, "Content-Type": "image/png" } });
        }
        if (/^\/private-media\/[0-9a-f]{24}$/.test(path)) {
            return new Response("Synthetic Repository download\n", {
                headers: { ...headers, "Content-Type": "text/plain", "Content-Disposition": "attachment" },
            });
        }
        if (path !== "/") return new Response(null, { status: 404, headers });
        return new Response(
            '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
                '<title>Repository fixture</title><link rel="stylesheet" href="/styles.css">' +
                '<div id="root"></div><script type="module" src="/bundle.js"></script></html>',
            {
                headers: {
                    ...headers,
                    "Content-Type": "text/html",
                    "Content-Security-Policy":
                        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'",
                },
            },
        );
    },
});
const origin = "http://127.0.0.1:" + server.port;
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(chrome) ? chrome : undefined);
const inspect = process.argv.includes("--inspect");
let browser;
try {
    browser = await chromium.launch({ executablePath, headless: !inspect, args: ["--disable-background-networking"] });
    const page = await browser.newPage({
        viewport: inspect ? { width: 1200, height: 850 } : { width: 390, height: 844 },
    });
    page.setDefaultTimeout(8000);
    const errors = [];
    const requests = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        requests.push(url);
        return url.origin === origin ? route.continue() : route.abort();
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const link = (name) => page.getByRole("link", { name, exact: true });
    const heading = page.getByRole("heading", { name: "Repository", exact: true });
    const storage = page.getByRole("region", { name: "Repository storage" });
    const dialog = page.getByRole("dialog");
    const visible = (locator) => locator.waitFor({ state: "visible" });
    const close = () => page.keyboard.press("Escape");
    const logs = () => page.evaluate(() => window.repositoryFixture);
    await page.goto(origin);
    await visible(heading);
    if (inspect) {
        console.log(
            "Synthetic Repository fixture at " +
                origin +
                " — choose Administrator, Moderator or Member. Close the page to stop.",
        );
        await new Promise((resolve) => {
            page.once("close", resolve);
            browser.once("disconnected", resolve);
        });
    } else {
        await visible(storage);
        assert.equal(await page.getByLabel("Sort by").inputValue(), "newest");
        const preview = button("Preview Garden photo");
        await visible(preview);
        await preview.locator("img").evaluate((image) => image.decode());
        await preview.click();
        await visible(dialog.getByRole("img", { name: "Garden photo" }));
        await close();
        assert.match(await link("Download Garden photo").getAttribute("href"), /^\/private-media\/[0-9a-f]{24}$/);
        const pendingDownload = page.waitForEvent("download");
        await link("Download Garden photo").click();
        assert.equal((await pendingDownload).suggestedFilename(), "garden-photo.png");

        await button("Next").click();
        await visible(page.getByText("Page 2", { exact: true }));
        await button("Previous").click();
        await visible(page.getByText("Page 1", { exact: true }));
        const search = page.getByLabel("Search files");
        await search.fill("missing");
        await search.press("Enter");
        await visible(page.getByText("No matching files", { exact: true }));
        await search.fill("simulate error");
        await search.press("Enter");
        await visible(page.getByRole("alert").getByText("Synthetic list failure."));
        await button("Try again").click();
        await visible(page.getByText("No matching files", { exact: true }));
        await search.fill("");
        await search.press("Enter");
        await visible(preview);

        await button("Upload files").click();
        const files = Array.from({ length: 6 }, (_, index) => ({
            name: index === 1 ? "retry.txt" : "notes-" + index + ".txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Synthetic document\n"),
        }));
        const input = dialog.locator('input[type="file"]');
        const accepted = (await input.getAttribute("accept")).split(",");
        assert.ok([".docx", ".xlsx", ".pptx"].every((extension) => accepted.includes(extension)));
        assert.equal(accepted.includes(".docm"), false);
        await visible(dialog.getByText(/Supported types are PDF, DOCX, XLSX, PPTX/));
        await input.setInputFiles({
            name: "sample.docx",
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            buffer: Buffer.from("Synthetic file picker input"),
        });
        await button("Remove sample.docx").click();
        await input.setInputFiles({ name: "script.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
        await visible(dialog.getByText(/unsupported file type/));
        await input.setInputFiles(files);
        assert.equal(await dialog.getByRole("listitem").count(), 5);
        await visible(dialog.getByText("Add up to five files at a time."));
        await dialog.getByLabel("Title", { exact: true }).first().fill("Updated upload title");
        await button("New category").click();
        await dialog.getByLabel("Category name").fill("Upload examples");
        await button("Add category").click();
        await dialog.getByLabel("Category", { exact: true }).nth(1).selectOption({ label: "Upload examples" });
        await dialog.getByRole("button", { name: "Upload files", exact: true }).click();
        await visible(dialog.getByText("You don’t have permission to upload here. Check your access."));
        await visible(dialog.getByRole("button", { name: "Retry failed files" }));
        await dialog.getByRole("button", { name: "Retry failed files" }).click();
        await visible(dialog.getByText("Uploaded", { exact: true }).nth(4));
        await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
        await visible(button("Upload files").and(page.locator(":focus")));
        const { usageCalls } = await logs();
        assert.equal(uploads.length, 6);
        assert.ok(uploads[1].categoryId);
        assert.match(uploads[1].requestId, /^[a-f0-9-]{36}$/);
        assert.equal(uploads[1].size, files[1].buffer.length);
        assert.equal(uploads[0].title, "Updated upload title");
        assert.equal(uploads.filter(({ name }) => name === "notes-0.txt").length, 1);
        assert.deepEqual(uploads[1], uploads[5], "retry reuses the request identity and payload");
        assert.ok(usageCalls >= 2);

        await button("Manage categories").click();
        await dialog.getByLabel("New category").fill("Workshop");
        await button("Create category").click();
        await button("Rename Workshop").click();
        await dialog.getByLabel("Rename category").fill("Workshop notes");
        await button("Save name").click();
        await button("Delete Workshop notes").click();
        await visible(dialog.getByText("Its documents will remain in the Repository under Uncategorised."));
        await button("Delete category").click();
        await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
        await page.getByLabel("Category", { exact: true }).selectOption("uncategorised");
        await visible(preview);

        await button("Actions for Garden photo").click();
        await page.getByRole("menuitem", { name: "Move to recycle bin" }).click();
        await dialog.getByRole("button", { name: "Move to recycle bin", exact: true }).click();
        await link("Download Garden photo").waitFor({ state: "hidden" });
        await button("Recycle bin").click();
        await visible(button("Restore Garden photo"));
        assert.equal(await link("Download Garden photo").count(), 0);
        await button("Restore Garden photo").click();
        await button("Restore Garden photo").waitFor({ state: "hidden" });
        await button("Library").click();
        await visible(preview);
        assert.ok((await logs()).usageCalls > usageCalls);
        await button("Actions for Updated upload title").click();
        await page.getByRole("menuitem", { name: "Move to recycle bin" }).click();
        await dialog.getByRole("button", { name: "Move to recycle bin", exact: true }).click();
        await link("Download Updated upload title").waitFor({ state: "hidden" });
        await button("Recycle bin").click();
        const deleteDocument = button("Delete permanently Updated upload title");
        const usedBefore = await storage.getByRole("progressbar").getAttribute("aria-valuenow");
        await deleteDocument.click();
        await visible(dialog.getByText(/You cannot undo this through the Repository/));
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await visible(button("Restore Updated upload title"));
        await deleteDocument.click();
        await dialog.getByRole("button", { name: "Delete permanently", exact: true }).click();
        await visible(page.getByText("Cleanup pending", { exact: true }));
        assert.equal(await storage.getByRole("progressbar").getAttribute("aria-valuenow"), usedBefore);
        assert.equal(await button("Restore Updated upload title").count(), 0);
        const retryDeletion = button("Retry deletion for Updated upload title");
        await retryDeletion.click();
        await dialog.getByRole("button", { name: "Delete permanently", exact: true }).click();
        await retryDeletion.waitFor({ state: "hidden" });
        await storage.locator('[role="progressbar"]:not([aria-valuenow="' + usedBefore + '"])').waitFor();
        await button("Library").click();
        await visible(preview);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

        await page.setViewportSize({ width: 1200, height: 850 });
        await page.getByLabel("Fixture role").selectOption("moderator");
        await storage.waitFor({ state: "detached" });
        await visible(button("Upload files"));
        assert.equal(await storage.count(), 0);
        assert.equal(await button("Recycle bin").count(), 0);
        await button("Actions for Garden photo").click();
        await page.getByRole("menuitem", { name: "Edit details" }).click();
        await dialog.getByLabel("Title", { exact: true }).fill("New garden title");
        await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
        await visible(button("Preview New garden title"));
        await page.getByLabel("Fixture role").selectOption("member");
        await button("Upload files").waitFor({ state: "detached" });
        await visible(heading);
        assert.equal(await button("Upload files").count(), 0);
        assert.equal(await button("Manage categories").count(), 0);
        assert.equal(await button("Actions for New garden title").count(), 0);
        await visible(link("Download New garden title"));
        assert.ok(requests.some((url) => url.pathname.startsWith("/private-media/")));
        assert.ok(requests.every((url) => url.origin === origin && !url.pathname.startsWith("/_next/")));
        assert.deepEqual(errors, []);
        console.log("Repository browser checks passed (mobile administrator, desktop moderator and member)");
    }
} finally {
    try {
        await browser?.close();
    } finally {
        server.stop(true);
    }
}
