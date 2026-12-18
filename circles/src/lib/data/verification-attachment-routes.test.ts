import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error Bun's runtime mock API is available when this test is run with `bun test`.
import { afterAll, mock } from "bun:test";
import { ObjectId } from "mongodb";
import { NextRequest } from "next/server";
import { Readable, PassThrough } from "stream";
import { text } from "node:stream/consumers";
import { assertVerificationBucketPrivate } from "./bucket-privacy";

const messageId = new ObjectId().toString();
const requestId = new ObjectId().toString();
const state: {
    viewerDid?: string;
    isAdmin: boolean;
    message: any;
    request: any;
    publicReads: number;
    publicContent: Buffer;
    storedContentType: string;
} = {
    viewerDid: undefined,
    isAdmin: false,
    message: null,
    request: null,
    publicReads: 0,
    publicContent: Buffer.from("inert stored document"),
    storedContentType: "application/pdf",
};

mock.module("@/lib/auth/auth", () => ({ getAuthenticatedUserDid: async () => state.viewerDid }));
mock.module("@/lib/data/user", () => ({
    getUserPrivate: async () => ({ did: state.viewerDid, isAdmin: state.isAdmin }),
}));
mock.module("@/lib/data/db", () => ({
    db: {
        collection: (name: string) => ({
            findOne: async (query: { _id: ObjectId }) => {
                if (name === "verificationMessages") {
                    return state.message?._id?.toString() === query._id.toString() ? state.message : null;
                }
                return state.request?._id?.toString() === query._id.toString() ? state.request : null;
            },
        }),
    },
    Circles: { findOne: async () => ({ circleType: "circle", moderationStatus }) },
}));
let moderationStatus = "active";
const modified = new Date("2026-01-01T00:00:00Z");
let sourceOverride: Readable | undefined;
let ignoreRange = false;
let responseEtag = '"fixture"';
function publicStream(start = 0, length = state.publicContent.length) {
    state.publicReads++;
    const partial = length !== state.publicContent.length;
    return Object.assign(sourceOverride ?? Readable.from([state.publicContent.subarray(start, start + length)]), {
        statusCode: partial && !ignoreRange ? 206 : 200,
        headers: {
            etag: responseEtag,
            "content-length": String(length),
            "content-range": partial ? `bytes ${start}-${start + length - 1}/${state.publicContent.length}` : undefined,
        },
    });
}

// Exercise real storage and locator handling. Only the MinIO transport is replaced.
const originalLocalStorage = process.env.LOCAL_FS_STORAGE;
process.env.LOCAL_FS_STORAGE = "false";
afterAll(() => {
    if (originalLocalStorage === undefined) delete process.env.LOCAL_FS_STORAGE;
    else process.env.LOCAL_FS_STORAGE = originalLocalStorage;
});

const calls: string[] = [];
let exists: boolean | Error = true;
let policy: string | { code: string } = { code: "NoSuchBucketPolicy" };
let stored = Buffer.from("private evidence");
mock.module("minio", () => ({
    Client: class {
        async bucketExists(bucket: string) {
            calls.push("exists " + bucket);
            if (exists instanceof Error) throw exists;
            return exists;
        }
        async getBucketPolicy(bucket: string) {
            calls.push("policy " + bucket);
            if (typeof policy !== "string") throw policy;
            return policy;
        }
        async putObject(bucket: string, key: string, data: Buffer) {
            calls.push("put " + bucket + "/" + key);
            stored = Buffer.from(data);
        }
        async statObject(bucket: string, key: string) {
            calls.push("stat " + bucket + "/" + key);
            return {
                size: state.publicContent.length,
                etag: "fixture",
                lastModified: modified,
                metaData: { "content-type": state.storedContentType },
            };
        }
        async getObject(bucket: string, key: string) {
            calls.push("get " + bucket + "/" + key);
            if (bucket === verificationBucketName) return Readable.from([stored]);
            return publicStream();
        }
        async getPartialObject(bucket: string, key: string, start: number, length: number) {
            calls.push(`range ${bucket}/${key} ${start} ${length}`);
            return publicStream(start, length);
        }
        async setBucketPolicy() {
            calls.push("set policy");
        }
        async makeBucket() {
            calls.push("create bucket");
        }
    },
}));

const { getVerificationFile, saveVerificationFile, saveFile, verificationBucketName } = await import("./storage");
const attachmentRoute = await import("@/app/verification-attachments/[messageId]/[attachmentIndex]/route");
const storageRoute = await import("@/app/storage/[...path]/route");
const uploadsRoute = await import("@/app/uploads/[...path]/route");
const { serializeVerificationAttachment } = await import("@/lib/data/verification-attachment-access");

const reset = () => {
    moderationStatus = "active";
    ignoreRange = false;
    sourceOverride = undefined;
    responseEtag = '"fixture"';
    state.viewerDid = "did:subject";
    state.isAdmin = false;
    state.message = {
        _id: new ObjectId(messageId),
        requestId,
        attachments: [
            {
                url: `verification-private://${requestId}/${messageId}/private-object.pdf`,
                fileName: "private-object.pdf",
                originalName: "evidence.pdf",
            },
        ],
        senderDid: "did:subject",
        senderRole: "applicant",
        body: "",
        createdAt: new Date("2026-01-01T00:00:00Z"),
    };
    state.request = { _id: new ObjectId(requestId), userDid: "did:subject" };
    calls.length = 0;
    policy = { code: "NoSuchBucketPolicy" };
    stored = Buffer.from("private evidence");
    state.publicReads = 0;
    state.publicContent = Buffer.from("inert stored document");
    state.storedContentType = "application/pdf";
};

const getAttachment = (id = messageId, index = "0") =>
    attachmentRoute.GET(new Request("http://localhost"), {
        params: Promise.resolve({ messageId: id, attachmentIndex: index }),
    });

test("anonymous verification attachment request fails without reading storage", async () => {
    reset();
    state.viewerDid = undefined;
    assert.equal((await getAttachment()).status, 404);
    assert.deepEqual(calls, []);
});

test("unrelated authenticated user fails", async () => {
    reset();
    state.viewerDid = "did:stranger";
    assert.equal((await getAttachment()).status, 403);
    assert.deepEqual(calls, []);
});

test("verification subject succeeds", async () => {
    reset();
    const response = await getAttachment();
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "private evidence");
    assert.equal(response.headers.get("content-disposition"), "attachment; filename*=UTF-8''evidence.pdf");
    assert.equal(response.headers.get("content-type"), "application/octet-stream");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy") ?? "", /^sandbox;/);
});

test("verification downloads ignore an inline document MIME type from storage", async () => {
    reset();
    state.storedContentType = "text/html";
    const response = await getAttachment();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/octet-stream");
    assert.match(response.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.match(response.headers.get("content-security-policy") ?? "", /^sandbox;/);
});

test("missing original name uses only the neutral attachment filename", async () => {
    reset();
    state.message.attachments[0].originalName = undefined;
    const response = await getAttachment();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-disposition"), "attachment; filename*=UTF-8''attachment");
    assert.doesNotMatch(response.headers.get("content-disposition") ?? "", /private-object\.pdf/);
});

test("attachment response sanitizes malicious original names and never emits the private filename", async () => {
    reset();
    state.message.attachments[0].originalName = "../malicious\r\n\u0000name.pdf";
    const response = await getAttachment();
    const disposition = response.headers.get("content-disposition") ?? "";
    assert.equal(disposition, "attachment; filename*=UTF-8''maliciousname.pdf");
    assert.doesNotMatch(disposition, /[\r\n\u0000-\u001f\u007f]/);
    assert.doesNotMatch(disposition, /private-object\.pdf/);
});

test("authorized admin succeeds", async () => {
    reset();
    state.viewerDid = "did:reviewer";
    state.isAdmin = true;
    assert.equal((await getAttachment()).status, 200);
});

test("invalid or out-of-range attachment index fails", async () => {
    reset();
    assert.equal((await getAttachment(messageId, "invalid")).status, 404);
    assert.equal((await getAttachment(messageId, "1")).status, 404);
    assert.deepEqual(calls, []);
});

test("wrong message ID fails", async () => {
    reset();
    assert.equal((await getAttachment(new ObjectId().toString())).status, 404);
    assert.deepEqual(calls, []);
});

for (const [name, route] of [
    ["storage", storageRoute],
    ["uploads", uploadsRoute],
] as const) {
    test(`/${name} refuses already stored evidence before any storage call on a bucket collision`, async () => {
        reset();
        const saved = await saveVerificationFile(
            new File(["previously stored evidence"], "proof.pdf"),
            requestId,
            messageId,
        );
        const path = [requestId, messageId, saved.fileName];
        assert.equal(await text((await getVerificationFile(saved.url)).stream), "previously stored evidence");
        const keys = ["MINIO_BUCKET", "MINIO_PRIVATE_BUCKET", "MINIO_VERIFICATION_BUCKET"];
        const original = keys.map((key) => process.env[key]);
        try {
            for (const [publicName, privateName, verificationName] of [
                [verificationBucketName, "circles-private", verificationBucketName],
                ["other-public", "private-test", verificationBucketName],
                ["circles", "circles", verificationBucketName],
                ["circles", verificationBucketName, verificationBucketName],
                ["circles", "private-test", "circles"],
                ["public-test", verificationBucketName, verificationBucketName],
                ["public-test", "circles", verificationBucketName],
                ["public-test", "private-test", "circles"],
                ["shared", "private-test", "shared"],
                ["circles-verification", "private-test", "renamed-verification"],
                ["circles-private", "renamed-private", verificationBucketName],
                ["", "private-test", verificationBucketName],
                ["public-test", " ", verificationBucketName],
                ["public-test", "private-test", ""],
            ]) {
                [process.env.MINIO_BUCKET, process.env.MINIO_PRIVATE_BUCKET, process.env.MINIO_VERIFICATION_BUCKET] = [
                    publicName,
                    privateName,
                    verificationName,
                ];
                calls.length = 0;
                const response = await route.GET(new NextRequest("http://localhost"), {
                    params: Promise.resolve({ path }),
                });
                assert.equal(response.status, 404);
                assert.equal(response.headers.get("cache-control"), "no-store");
                assert.deepEqual(await response.json(), { error: "Not found" });
                assert.deepEqual(calls, []);
            }
        } finally {
            keys.forEach((key, index) => {
                if (original[index] === undefined) delete process.env[key];
                else process.env[key] = original[index];
            });
        }
        assert.equal(await text((await getVerificationFile(saved.url)).stream), "previously stored evidence");
    });

    test(`/${name} blocks historical verification evidence`, async () => {
        reset();
        const response = await route.GET(new NextRequest("http://localhost"), {
            params: Promise.resolve({ path: ["owner", "verification-attachment1.pdf"] }),
        });
        assert.equal(response.status, 404);
        assert.equal(state.publicReads, 0);
    });

    for (const [filename, signature, contentType] of [
        ["profile.png", "89504e470d0a1a0a", "image/png"],
        ["profile.JPG", "ffd8ff", "image/jpeg"],
        ["profile.gif", "474946383961", "image/gif"],
        ["profile.webp", "524946460400000057454250", "image/webp"],
    ]) {
        test(`/${name} serves a matching ${contentType} signature inline`, async () => {
            reset();
            state.publicContent = Buffer.from(signature, "hex");
            const response = await route.GET(new NextRequest("http://localhost"), {
                params: Promise.resolve({ path: ["owner", filename] }),
            });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("content-type"), contentType);
            assert.equal(response.headers.get("content-disposition"), "inline");
            assert.equal(response.headers.get("cache-control"), "no-store");
            assert.equal(response.headers.get("x-content-type-options"), "nosniff");
            assert.match(response.headers.get("content-security-policy") ?? "", /^sandbox;/);
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), state.publicContent);
            assert.equal(state.publicReads, 1);
        });
    }

    for (const [filename, signature] of [
        ["profile.gif", "c74946383961"],
        ["profile.webp", "d24946460400000057454250"],
    ]) {
        test(`/${name} rejects a non-ASCII lookalike signature for ${filename}`, async () => {
            reset();
            state.publicContent = Buffer.from(signature, "hex");
            const response = await route.GET(new NextRequest("http://localhost"), {
                params: Promise.resolve({ path: ["owner", filename] }),
            });
            assert.equal(response.headers.get("content-type"), "application/octet-stream");
            assert.equal(response.headers.get("content-disposition"), "attachment");
        });
    }

    for (const filename of ["misleading.jpg", "graphic.svg", "report.pdf", "notes.html", "notes"]) {
        test(`/${name} downloads unsupported or mismatched media ${filename}`, async () => {
            reset();
            const response = await route.GET(new NextRequest("http://localhost"), {
                params: Promise.resolve({ path: ["owner", filename] }),
            });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("content-type"), "application/octet-stream");
            assert.equal(response.headers.get("content-disposition"), "attachment");
            assert.equal(response.headers.get("x-content-type-options"), "nosniff");
            assert.match(response.headers.get("content-security-policy") ?? "", /^sandbox;/);
            assert.equal(await response.text(), "inert stored document");
        });
    }
}

test("browser verification DTO exposes only route URL and original display name", () => {
    reset();
    state.message.attachments[0].originalName = "../evidence.pdf";
    const attachment = serializeVerificationAttachment(state.message.attachments[0], messageId, 0);
    assert.deepEqual(attachment, {
        url: `/verification-attachments/${messageId}/0`,
        originalName: "evidence.pdf",
    });
    assert.doesNotMatch(JSON.stringify(attachment), /verification-private:\/\//);
    assert.doesNotMatch(JSON.stringify(attachment), /private-object\.pdf/);
    assert.equal("fileName" in attachment, false);
});

const bucket = verificationBucketName;
const file = new File(["synthetic evidence"], "test.pdf", { type: "application/pdf" });
const upload = () => saveVerificationFile(file, "request", "message");
const read = () => getVerificationFile("verification-private://request/message/test.pdf");
const checks = ["exists " + bucket, "policy " + bucket];
const deny = {
    Effect: "Deny",
    Principal: { AWS: ["*"] },
    Action: ["s3:DeleteObject"],
    Resource: ["arn:aws:s3:::" + bucket + "/*"],
};
const allow = { ...deny, Effect: "Allow", Action: "s3:GetObject" };
const document = (Statement: unknown) => JSON.stringify({ Version: "2012-10-17", Statement });

for (const [name, response] of [
    ["NoSuchBucketPolicy", { code: "NoSuchBucketPolicy" }],
    ["NoSuchPolicy", { code: "NoSuchPolicy" }],
    ["protective deny", document([deny])],
    [
        "conditional deny",
        document({ ...deny, Principal: "*", Condition: { Bool: { "aws:SecureTransport": "false" } } }),
    ],
] as const) {
    test(name + " permits a private round trip without policy mutation", async () => {
        calls.length = 0;
        policy = response;
        const saved = await upload();
        const key = "request/message/" + saved.fileName;
        assert.equal(saved.url, "verification-private://" + key);
        const result = await getVerificationFile(saved.url);
        assert.equal(result.contentType, file.type);
        assert.equal(await text(result.stream), "synthetic evidence");
        const object = bucket + "/" + key;
        assert.deepEqual(calls, [...checks, "put " + object, ...checks, "stat " + object, "get " + object]);
    });
}

for (const [name, response] of [
    ["anonymous read", document([allow])],
    ["wildcard grant alongside deny", document([deny, { ...allow, Action: "s3:*" }])],
    ["anonymous write", document({ ...allow, Action: "s3:PutObject" })],
    ["unverified named grant", document({ ...allow, Principal: { AWS: "arn:aws:iam::123456789012:root" } })],
    ["malformed JSON", "{"],
    ["null policy", "null"],
    ["missing statements", "{}"],
    ["empty statements", document([])],
    ["incomplete deny", document([{ Effect: "Deny" }])],
    ["denied policy read", { code: "AccessDenied" }],
    ["unavailable policy service", { code: "ETIMEDOUT" }],
    ["ambiguous 404", { code: "NotFound" }],
    ["bucket disappeared", { code: "NoSuchBucket" }],
] as const) {
    test(name + " blocks upload and retrieval before object access", async () => {
        calls.length = 0;
        policy = response;
        await assert.rejects(upload());
        await assert.rejects(read());
        assert.deepEqual(calls, [...checks, ...checks]);
    });
}

test("denied bucket lookup blocks both operations before policy or object access", async () => {
    calls.length = 0;
    exists = new Error("AccessDenied");
    try {
        await assert.rejects(upload(), /AccessDenied/);
        await assert.rejects(read(), /AccessDenied/);
        assert.deepEqual(calls, [checks[0], checks[0]]);
    } finally {
        exists = true;
    }
});

test("missing buckets are never created or assigned a policy", async () => {
    calls.length = 0;
    exists = false;
    try {
        await assert.rejects(upload(), /missing/);
        await assert.rejects(read(), /missing/);
        await assert.rejects(saveFile(file, "profile", "owner", true), /missing/);
        assert.deepEqual(calls, [checks[0], checks[0], "exists circles"]);
    } finally {
        exists = true;
    }
});

test("empty and shared bucket names fail before contacting storage", async () => {
    for (const name of [
        "",
        " ",
        "circles",
        process.env.MINIO_BUCKET || "circles",
        process.env.MINIO_PRIVATE_BUCKET || "circles-private",
    ]) {
        await assert.rejects(assertVerificationBucketPrivate({} as never, name), /separate bucket/);
    }
});

test("existing public uploads and authorized legacy reads need no policy changes", async () => {
    calls.length = 0;
    const saved = await saveFile(file, "profile", "owner", true);
    assert.equal(saved.url, "/storage/owner/" + saved.fileName);
    const legacy = "owner/verification-attachment1.pdf";
    await getVerificationFile("/storage/" + legacy);
    assert.deepEqual(calls, [
        "exists circles",
        "put circles/owner/" + saved.fileName,
        "stat circles/" + legacy,
        "get circles/" + legacy,
    ]);
});

function deliver(headers: Record<string, string> = {}, filename = "file.bin", signal?: AbortSignal) {
    return storageRoute.GET(new Request("http://localhost", { headers, signal }), {
        params: Promise.resolve({ path: ["owner", filename] }),
    });
}

for (const [name, route] of [
    ["storage", storageRoute],
    ["uploads", uploadsRoute],
] as const) {
    test(`/${name} checks circle lifecycle before stat, ranges, HEAD or conditional responses`, async () => {
        reset();
        const params = Promise.resolve({ path: [requestId, "file.png"] });
        for (const status of ["removed", "suspended"]) {
            moderationStatus = status;
            for (const method of ["GET", "HEAD"]) {
                const response = await route[method as "GET" | "HEAD"](
                    new Request("http://localhost", {
                        method,
                        headers: { Range: "bytes=0-2", "If-None-Match": "*" },
                    }),
                    { params },
                );
                assert.equal(response.status, 404);
                assert.equal(response.headers.has("etag"), false);
                assert.deepEqual(calls, []);
            }
        }
        for (const status of ["paused", "active"]) {
            moderationStatus = status;
            const response = await route.GET(new Request("http://localhost"), { params });
            assert.equal(response.status, 200);
            assert.equal(await response.text(), state.publicContent.toString());
        }
    });
}

test("single ranges, suffixes, clipping, empty objects and invalid ranges", async () => {
    reset();
    state.publicContent = Buffer.from("0123456789");
    for (const [range, result, bounds] of [
        ["2-4", "234", "2-4"],
        ["-2", "89", "8-9"],
        ["7-", "789", "7-9"],
        ["8-99", "89", "8-9"],
        ["0-9", "0123456789", "0-9"],
    ]) {
        const response = await deliver({ Range: "bytes=" + range });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get("content-range"), "bytes " + bounds + "/10");
        assert.equal(response.headers.get("content-length"), String(result.length));
        assert.equal(await response.text(), result);
    }
    const reads = state.publicReads;
    for (const range of [
        "bytes=10-",
        "bytes=4-1",
        "bytes=-0",
        "bytes=-",
        "bytes=0-1,4-6",
        "bytes=bad",
        "bytes=9007199254740992-",
    ]) {
        const response = await deliver({ Range: range });
        assert.equal(response.status, 416);
        assert.equal(response.headers.get("content-range"), "bytes */10");
        assert.equal(response.body, null);
    }
    state.publicContent = Buffer.alloc(0);
    assert.equal((await deliver({ Range: "bytes=0-" })).status, 416);
    assert.equal(await (await deliver()).text(), "");
    assert.equal(state.publicReads, reads);
});

test("validators honor precedence, strong versus weak matching and If-Range", async () => {
    reset();
    for (const [headers, status] of [
        [{ "If-None-Match": 'W/"fixture"', Range: "bytes=8-" }, 304],
        [{ "If-Modified-Since": modified.toUTCString() }, 304],
        [{ "If-Match": 'W/"fixture"' }, 412],
        [{ "If-Unmodified-Since": "Thu, 01 Jan 1970 00:00:00 GMT" }, 412],
    ] as const) {
        const response = await deliver(headers);
        assert.equal(response.status, status);
        assert.equal(response.headers.get("etag"), '"fixture"');
        assert.equal(response.body, null);
    }
    assert.equal(state.publicReads, 0);
    const full = await deliver({
        "If-None-Match": '"other"',
        "If-Modified-Since": modified.toUTCString(),
        Range: "bytes=1-3",
        "If-Range": 'W/"fixture"',
    });
    assert.equal(full.status, 200);
    assert.equal(await full.text(), state.publicContent.toString());
    const part = await deliver({ "If-Range": '"fixture"', Range: "bytes=1-3" });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), "ner");
});

test("HEAD probes only the signature and later offsets cannot authorize inline media", async () => {
    reset();
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    state.publicContent = Buffer.concat([png, Buffer.alloc(8), png]);
    const head = await storageRoute.HEAD(new Request("http://localhost", { method: "HEAD" }), {
        params: Promise.resolve({ path: ["owner", "pic.png"] }),
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "image/png");
    assert.equal(head.headers.get("content-length"), "24");
    assert.equal(head.body, null);
    assert.equal(calls.at(-1), "range circles/owner/pic.png 0 12");
    const later = await deliver({ Range: "bytes=16-" }, "pic.png");
    assert.equal(later.headers.get("content-disposition"), "attachment");
    assert.equal(later.headers.get("content-type"), "application/octet-stream");
    assert.equal(later.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await later.arrayBuffer()), png);
});

test("split signature is replayed intact, without waiting for the whole object", async () => {
    reset();
    state.publicContent = Buffer.from("89504e470d0a1a0a00000000123456", "hex");
    const stream = new PassThrough();
    sourceOverride = stream;
    stream.write(state.publicContent.subarray(0, 3));
    const pending = deliver({}, "pic.png");
    await new Promise((resolve) => setImmediate(resolve));
    stream.write(state.publicContent.subarray(3, 12));
    const response = await pending;
    assert.equal(response.headers.get("content-type"), "image/png");
    stream.end(state.publicContent.subarray(12));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), state.publicContent);
});

test("consumer cancellation and request abort destroy the source", async () => {
    for (const abort of [false, true]) {
        reset();
        const controller = new AbortController();
        const stream = new PassThrough();
        sourceOverride = stream;
        stream.write(Buffer.alloc(12));
        const response = await deliver({}, "file.bin", controller.signal);
        if (abort) controller.abort();
        else await response.body!.cancel();
        assert.ok(stream.destroyed);
    }
});

test("changed objects and short prefixes fail before headers, late errors and truncation reject the body", async () => {
    reset();
    ignoreRange = true;
    sourceOverride = new PassThrough();
    assert.equal((await deliver({ Range: "bytes=1-3" })).status, 502);
    assert.ok(sourceOverride.destroyed);
    reset();
    responseEtag = '"replaced"';
    assert.equal((await deliver()).status, 502);
    reset();
    sourceOverride = Readable.from([Buffer.from("short")]);
    assert.equal((await deliver()).status, 502);
    for (const fail of [false, true]) {
        const stream = new PassThrough();
        sourceOverride = stream;
        stream.write(Buffer.alloc(12));
        const response = await deliver();
        assert.equal(response.status, 200);
        const reading = response.arrayBuffer();
        if (fail) stream.destroy(new Error("upstream interrupted"));
        else stream.end();
        await assert.rejects(reading);
        assert.ok(stream.destroyed);
    }
});

test("a public override fails before public writes, legacy reads or verification access", async () => {
    reset();
    const original = process.env.MINIO_BUCKET;
    try {
        process.env.MINIO_BUCKET = "other-public";
        await assert.rejects(saveFile(file, "profile", "owner", true), /circles/);
        await assert.rejects(getVerificationFile("/storage/owner/verification-attachment1.pdf"), /circles/);
        await assert.rejects(upload(), /separate bucket/);
        await assert.rejects(read(), /separate bucket/);
        assert.deepEqual(calls, []);
    } finally {
        if (original === undefined) delete process.env.MINIO_BUCKET;
        else process.env.MINIO_BUCKET = original;
    }
});

test("aborting while waiting for a signature releases the upstream stream", async () => {
    reset();
    const controller = new AbortController();
    const source = new PassThrough();
    sourceOverride = source;
    source.write(Buffer.from([0x89]));
    const pending = deliver({}, "image.png", controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    assert.equal((await pending).status, 502);
    assert.ok(source.destroyed);
});
