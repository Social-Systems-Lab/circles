import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { errors } from "jose";
import { ObjectId } from "mongodb";
import { NextRequest } from "next/server";
import { addUploadFiles, postRepositoryUpload, submitUploadBatch } from "@/components/modules/repository/repository-ui";
import { canAccessRepository } from "@/lib/data/repository-access";
import { middleware, config } from "@/middleware";
import { createRepositoryUploadHandler } from "./handler";

const MiB = 1024 * 1024;
const maxBody = 25 * MiB + 64 * 1024;
const origin = "http://127.0.0.1:1";
const id = new ObjectId();
const circleId = id.toHexString();
const url = origin + "/api/repository/" + circleId + "/upload";
const context = { params: Promise.resolve({ circleId }) };
const viewer = "did:moderator";
const requestId = randomUUID();

function form(size = 12) {
    const data = new FormData();
    data.set("file", new File([new Uint8Array(size).fill(65)], "notes.txt", { type: "text/plain" }));
    data.set("requestId", requestId);
    return data;
}

function post(body: BodyInit, headers: Record<string, string> = {}) {
    const options = { method: "POST", headers: { origin, ...headers }, body, duplex: "half" };
    return new Request(url, options);
}

function fixture(idleMs?: number) {
    const state = {
        beforeUpload: async () => {},
        enabled: true,
        optedIn: true,
        role: "moderators",
        authenticated: true,
        expired: false,
        uploads: [] as { did: string | undefined; circle: string; size: number; values: unknown }[],
    };
    const handle = createRepositoryUploadHandler({
        idleMs,
        authenticate: async () => {
            if (state.expired) throw new errors.JWTInvalid("expired");
            return state.authenticated ? viewer : undefined;
        },
        authorize: (did, circle, operation) =>
            canAccessRepository(did, circle, operation, {
                isBackendEnabled: () => state.enabled,
                findCircle: async () => ({
                    _id: id,
                    circleType: "circle",
                    enabledModules: state.optedIn ? ["repository"] : [],
                }),
                findMember: async () => ({ circleId, userDid: viewer, userGroups: [state.role] }),
            }),
        upload: async (did, circle, file, values) => {
            await state.beforeUpload();
            state.uploads.push({ did, circle, size: file.size, values: { ...(values as object) } });
            return { id: "0123456789abcdef01234567" };
        },
    });
    return { state, handle };
}

for (const size of [10, 11, 25]) {
    test(`accepts ${size} MiB and preserves all upload fields without Content-Length`, async () => {
        const { state, handle } = fixture();
        const data = form(size * MiB);
        const fields = { title: "Notes", description: "Meeting notes", categoryId: new ObjectId().toHexString() };
        for (const [name, value] of Object.entries(fields)) data.set(name, value);
        const request = post(data);
        assert.equal(request.headers.has("content-length"), false);
        const response = await handle(request, context);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(state.uploads, [
            { did: viewer, circle: circleId, size: size * MiB, values: { requestId, ...fields } },
        ]);
    });
}

test("the independent file limit rejects a 25 MiB plus one byte file inside the framing allowance", async () => {
    const { state, handle } = fixture();
    const request = post(form(25 * MiB + 1));
    const response = await handle(request, context);
    assert.equal(response.status, 413);
    assert.match((await response.json()).message, /25 MiB/);
    assert.equal(state.uploads.length, 0);
});

const multipart = { "content-type": "multipart/form-data; boundary=fixture" };
const fileHeader =
    '--fixture\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n';
const end = "\r\n--fixture--\r\n";
const field = (key: string, value: string) =>
    '--fixture\r\nContent-Disposition: form-data; name="' + key + '"\r\n\r\n' + value + "\r\n";

// Legal header whitespace distributed across five parts reaches the wire cap without exceeding a field limit.
function maxRequest(extra: boolean, length?: string, extraPadding = 0) {
    const fields =
        field("requestId", requestId) + field("title", "A") + field("description", "B") + field("categoryId", circleId);
    const base = fields + fileHeader;
    let padding = 65536 + extraPadding - base.length - end.length;
    const start = base.replaceAll("form-data;", () => {
        const count = Math.min(14000, padding);
        padding -= count;
        return " ".repeat(count) + "form-data;";
    });
    const state = { reads: 0, sent: 0, cancelled: false };
    const stream = new ReadableStream(
        {
            pull(controller) {
                const n = state.reads++;
                if (n > 402 || (n === 402 && !extra)) return controller.close();
                const chunk =
                    n === 0
                        ? Buffer.from(start)
                        : n <= 400
                          ? Buffer.alloc(65536, 65)
                          : n === 401
                            ? Buffer.from(end)
                            : Buffer.from("!");
                state.sent += chunk.length;
                controller.enqueue(chunk);
            },
            cancel() {
                state.cancelled = true;
            },
        },
        { highWaterMark: 0 },
    );
    const request = post(stream, multipart);
    if (length) request.headers.set("content-length", length);
    return { state, request };
}

test("the first byte above the wire limit cancels the stream even when length is absent or understated", async () => {
    for (const length of [undefined, "100"]) {
        const { state, handle } = fixture();
        const input = maxRequest(true, length);
        assert.equal((await handle(input.request, context)).status, 413);
        assert.equal(input.state.sent, maxBody + 1);
        assert.equal(input.state.cancelled, true);
        assert.equal(state.uploads.length, 0);
    }
});

test("only one simultaneous maximum request is read across handlers, then a retry succeeds", async () => {
    const a = fixture(),
        b = fixture();
    const first = maxRequest(false, String(maxBody)),
        second = maxRequest(false);
    const [accepted, rejected] = await Promise.all([
        a.handle(first.request, context),
        b.handle(second.request, context),
    ]);
    assert.equal(accepted.status, 200);
    assert.equal(first.state.sent, maxBody);
    assert.equal(rejected.status, 429);
    assert.equal(second.state.reads, 0);
    assert.equal(b.state.uploads.length, 0);
    assert.equal((await b.handle(second.request, context)).status, 200);
    assert.deepEqual(b.state.uploads, a.state.uploads);
});

test("rejects excessive framing before reading file data", async () => {
    const { state, handle } = fixture();
    const input = maxRequest(false, undefined, 1024);
    assert.equal((await handle(input.request, context)).status, 413);
    assert.equal(input.state.reads, 1);
    assert.equal(input.state.cancelled, true);
    assert.equal(state.uploads.length, 0);
});

test("rejects excessive declared length before reading and conflicting lengths before upload", async () => {
    const { state, handle } = fixture();
    const large = post(form(), { "content-length": String(maxBody + 1) });
    assert.equal((await handle(large, context)).status, 413);
    assert.equal(large.bodyUsed, false);
    for (const length of ["1", "abc", "-1"]) {
        assert.equal((await handle(post(form(), { "content-length": length }), context)).status, 400);
    }
    assert.equal(state.uploads.length, 0);
});

test("rejects duplicate files, duplicate metadata, unknown fields, missing files and malformed multipart", async () => {
    const { state, handle } = fixture();
    const duplicate = form();
    duplicate.append("file", new File(["another"], "other.txt"));
    const repeated = form();
    repeated.append("requestId", randomUUID());
    const extra = form();
    extra.append("circleId", circleId);
    const missing = form();
    missing.delete("file");
    for (const request of [
        post(duplicate),
        post(repeated),
        post(extra),
        post(missing),
        post("broken", { "content-type": "multipart/form-data" }),
        post('--cut\r\nContent-Disposition: form-data; name="file"\r\n\r\nnot closed', {
            "content-type": "multipart/form-data; boundary=cut",
        }),
    ])
        assert.equal((await handle(request, context)).status, 400);
    assert.equal((await handle(post("plain text"), context)).status, 415);
    assert.equal(state.uploads.length, 0);
});

test("origin, session, global and circle gates, ID and upload permission all precede the first body read", async () => {
    for (const [patch, headers, status, target] of [
        [{}, { origin: "https://unrelated.invalid" }, 403],
        [{}, { origin: "" }, 403],
        [{}, { "sec-fetch-site": "cross-site" }, 403],
        [{ authenticated: false }, {}, 401],
        [{ expired: true }, {}, 401],
        [{ enabled: false }, {}, 404],
        [{ optedIn: false }, {}, 404],
        [{ role: "members" }, {}, 404],
        [{}, {}, 404, "bad-id"],
        [{}, {}, 404, new ObjectId().toHexString()],
    ] as const) {
        const { state, handle } = fixture();
        Object.assign(state, patch);
        let reads = 0;
        const body = new ReadableStream(
            {
                pull(controller) {
                    reads++;
                    controller.close();
                },
            },
            { highWaterMark: 0 },
        );
        const request = post(body, { "content-type": "multipart/form-data; boundary=fixture", ...headers });
        const response = await handle(request, { params: Promise.resolve({ circleId: target ?? circleId }) });
        assert.equal(response.status, status);
        assert.equal(request.bodyUsed, false);
        assert.equal(reads, 0);
        assert.equal(state.uploads.length, 0);
    }
});

test("maintenance mode still blocks uploads before the body is read", async () => {
    const { state, handle } = fixture();
    const previous = process.env.NEXT_PUBLIC_MAINTENANCE_MODE;
    try {
        process.env.NEXT_PUBLIC_MAINTENANCE_MODE = "true";
        const request = post(form());
        assert.equal((await handle(request, context)).status, 503);
        assert.equal(request.bodyUsed, false);
        assert.equal(state.uploads.length, 0);
    } finally {
        if (previous === undefined) delete process.env.NEXT_PUBLIC_MAINTENANCE_MODE;
        else process.env.NEXT_PUBLIC_MAINTENANCE_MODE = previous;
    }
});

test("December limits still protect general multipart POSTs and only the API uses the new transport", async () => {
    const { default: next } = await import(pathToFileURL("next.config.mjs").href);
    const limit = 10 * MiB + 64 * 1024;
    assert.equal(next.experimental.middlewareClientMaxBodySize, limit);
    assert.equal(next.env.MIDDLEWARE_BODY_SIZE_LIMIT, String(limit));
    assert.equal(next.experimental.serverActions.bodySizeLimit, "50mb");
    for (const name of ["nginx.conf", "nginx.staging.conf"]) {
        assert.match(readFileSync("nginx/" + name, "utf8"), /client_max_body_size\s+500m;/);
    }
    const matches = new RegExp("^" + config.matcher[0] + "$");
    assert.equal(matches.test(new URL(url).pathname), false);
    assert.equal(matches.test("/circles/example/repository"), true);
    const before = process.env.MIDDLEWARE_BODY_SIZE_LIMIT;
    try {
        process.env.MIDDLEWARE_BODY_SIZE_LIMIT = String(limit);
        const request = new NextRequest(origin + "/circles/example/repository", {
            method: "POST",
            headers: { "content-type": "multipart/form-data; boundary=test", "content-length": String(limit + 1) },
        });
        assert.equal((await middleware(request))?.status, 413);
    } finally {
        if (before === undefined) delete process.env.MIDDLEWARE_BODY_SIZE_LIMIT;
        else process.env.MIDDLEWARE_BODY_SIZE_LIMIT = before;
    }
    const actions = readFileSync("src/app/circles/[handle]/repository/actions.ts", "utf8");
    assert.doesNotMatch(actions, /export async function uploadRepositoryFile|uploads\.upload\(/);
});

test("invalid boundaries fail before the first read", async () => {
    const { handle } = fixture();
    for (const suffix of [
        "",
        "; boundary=",
        '; boundary=""',
        '; boundary="abc ',
        "; boundary=a; boundary=b",
        "; boundary=" + "a".repeat(71),
        '; boundary="a@b"',
        "; boundary=bad space",
    ]) {
        const request = post("no bytes needed", { "content-type": "multipart/form-data" + suffix });
        assert.equal((await handle(request, context)).status, 400);
        assert.equal(request.bodyUsed, false);
    }
});

test("one-byte fragmentation preserves UTF-8, quoted boundaries and file bytes", async () => {
    const { handle, state } = fixture();
    const raw = Buffer.from(field("requestId", requestId) + field("title", "Résumé") + fileHeader + "abcd" + end);
    let index = 0;
    const stream = new ReadableStream({
        pull(c) {
            if (index === raw.length) c.close();
            else c.enqueue(raw.subarray(index, ++index));
        },
    });
    const result = await handle(post(stream, { "content-type": 'multipart/form-data; boundary="fixture"' }), context);
    assert.equal(result.status, 200);
    assert.equal(state.uploads[0].size, 4);
    assert.deepEqual(state.uploads[0].values, { requestId, title: "Résumé" });
});

test("rejects malformed part structure, truncated endings, extra parts and forbidden headers", async () => {
    const { handle, state } = fixture();
    const base = field("requestId", requestId) + fileHeader + "abc";
    for (const bad of [
        base + end.slice(0, -3),
        base + end + "garbage",
        base.replace("--fixture\r\n", "--fixtureXX") + end,
        base.replace("text/plain", "text/plain\r\nContent-Type: text/html") + end,
        base.replace("text/plain", "text/plain\r\nContent-Transfer-Encoding: base64") + end,
        base.replace('name="file"', 'name="other"; name="file"') + end,
        base.replace('name="file"', 'name="file"\r\nbad') + end,
        base.replace('name="file"', 'name="file"; name="other"') + end,
        base.replace('name="file"', 'name="file"; filename="a.txt"') + end,
        field("title", "A") +
            field("description", "B") +
            field("categoryId", circleId) +
            base +
            "\r\n" +
            field("title", "C") +
            end,
    ])
        assert.equal((await handle(post(bad, multipart), context)).status, 400);
    assert.equal(state.uploads.length, 0);
});

test("rejects empty or incomplete parts even alongside an otherwise valid upload", async () => {
    const { handle, state } = fixture();
    const id = field("requestId", requestId);
    const file = fileHeader + "notes\r\n";
    const closing = "--fixture--\r\n";
    for (const broken of [
        "--fixture\r\n",
        "--fixture\r\n\r\n",
        '--fixture\r\nContent-Disposition: form-data; name="title"\r\n',
    ]) {
        for (const body of [broken + id + file, id + broken + file, id + file + broken]) {
            assert.equal((await handle(post(body + closing, multipart), context)).status, 400);
        }
    }
    assert.equal(state.uploads.length, 0);
});

test("invalid first parts cancel immediately without requesting the remaining body", async () => {
    const { state, handle } = fixture();
    for (const [start, status] of [
        [field("unexpected", "x"), 400],
        [field("title", "x".repeat(201)) + fileHeader, 400],
        [field("description", "x".repeat(4001)) + fileHeader, 400],
        [field("requestId", requestId) + field("requestId", requestId), 400],
        [fileHeader + "one\r\n" + fileHeader + "two", 400],
        [field("title", "x".repeat(601)), 413],
        [field("description", "x".repeat(12001)), 413],
        [field("categoryId", "x".repeat(25)), 413],
        [field("requestId", "x".repeat(37)), 413],
        ["--fixture\r\nContent-Disposition: " + "a".repeat(18000), 413],
    ] as const) {
        let reads = 0,
            cancelled = false;
        const stream = new ReadableStream(
            {
                pull(c) {
                    if (++reads === 1) c.enqueue(Buffer.from(start + "z".repeat(80)));
                    else c.close();
                },
                cancel() {
                    cancelled = true;
                },
            },
            { highWaterMark: 0 },
        );
        const response = await handle(post(stream, multipart), context);
        assert.equal(response.status, status, start.slice(-45));
        assert.equal(reads, 1);
        assert.equal(cancelled, true);
    }
    assert.equal(state.uploads.length, 0);
    assert.equal((await handle(post(form()), context)).status, 200);
});

test("a stalled, aborted or disconnected client releases capacity without publishing", async () => {
    const { handle, state } = fixture(35);
    for (const reason of ["stall", "abort", "disconnect"]) {
        const abort = new AbortController();
        let cancelled = false;
        const stream = new ReadableStream(
            {
                pull(c) {
                    if (reason === "abort") abort.abort();
                    if (reason === "disconnect") c.error(new Error("lost client"));
                },
                cancel() {
                    cancelled = true;
                    return new Promise<void>(() => {});
                },
            },
            { highWaterMark: 0 },
        );
        const request = new Request(post(stream, multipart), { signal: abort.signal });
        const response = await handle(request, context);
        assert.equal(response.status, reason === "stall" ? 408 : 400);
        if (reason !== "disconnect") assert.equal(cancelled, true);
        assert.equal(state.uploads.length, 0);
    }
    assert.equal((await handle(post(form()), context)).status, 200);
});

test("capacity covers storage and is released after an unexpected exception", async () => {
    const { handle, state } = fixture();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
        release = resolve;
    });
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
        started = resolve;
    });
    state.beforeUpload = async () => {
        started();
        await pending;
        throw new Error("sensitive driver data");
    };
    const result = handle(post(form()), context);
    await writing;
    try {
        const other = post(form());
        assert.equal((await handle(other, context)).status, 429);
        assert.equal(other.bodyUsed, false);
    } finally {
        release();
    }
    const response = await result;
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /sensitive/);
    assert.equal((await fixture().handle(post(form()), context)).status, 200);
});

test("production requires an explicit trusted origin and ignores spoofed host headers", async () => {
    const { handle } = fixture();
    const env = {
        ...process.env,
        NODE_ENV: "production" as const,
        CIRCLES_URL: "",
        NEXT_PUBLIC_SITE_URL: "https://other.invalid",
    };
    const previous = process.env;
    try {
        process.env = env;
        const headers = {
            origin: "https://other.invalid",
            host: "other.invalid",
            "x-forwarded-host": "other.invalid",
            "x-forwarded-proto": "https",
        };
        for (const configured of ["", "bad", "http://other.invalid", "https://trusted.invalid"]) {
            env.CIRCLES_URL = configured;
            const request = post(form(), headers);
            assert.equal((await handle(request, context)).status, 403);
            assert.equal(request.bodyUsed, false);
        }
        assert.equal((await handle(post(form(), { origin: "https://trusted.invalid" }), context)).status, 200);
    } finally {
        process.env = previous;
    }
});

test("the queue retains its request ID and distinguishes safe retry messages even for HTML errors", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response("private diagnostics", { status: 500 }));
    const item = addUploadFiles([], [new File(["x"], "notes.txt")], () => requestId).next[0];
    for (const [status, message] of [
        [401, /session expired/],
        [404, /permission/],
        [429, /in progress/],
        [503, /temporarily unavailable/],
        [408, /timed out/],
    ] as const) {
        fetch.mock.mockImplementation(async () => new Response("private diagnostics", { status }));
        await submitUploadBatch(
            [item],
            (data) => postRepositoryUpload(circleId, data),
            (id, patch) => {
                assert.equal(id, requestId);
                Object.assign(item, patch);
            },
        );
        assert.equal(item.status, "failed");
        assert.match(item.error!, message);
        const data = fetch.mock.calls.at(-1)!.arguments[1]?.body as FormData;
        assert.equal(data.get("requestId"), requestId);
    }
});
