import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { request as httpRequest } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient, ObjectId } from "mongodb";
import { createPrivateMediaGetHandler } from "@/app/private-media/[mediaId]/handler";
import type { Circle, Member, PrivateMedia } from "@/models/models";
import type { RepositoryCategory, RepositoryDocument } from "@/models/repository";
import { prepareRepositoryPrivateMedia, repositoryPutTransport } from "./private-media";
import { canAccessRepository, canReadRepositoryMedia } from "./repository-access";
import { createRepositoryCatalog } from "./repository-catalog";
import { REPOSITORY_MAX_FILE_BYTES } from "./repository-file-policy";
import {
    createRepositoryQuotaStore,
    REPOSITORY_DEFAULT_STORAGE_BYTES,
    REPOSITORY_HOLD_MS,
    REPOSITORY_RETENTION_MS,
    type RepositoryQuota,
} from "./repository-quota";
import { createRepositoryUploads, readRepositoryUploadForm } from "./repository-upload";

const fixtureBinary = process.env.REPOSITORY_TEST_MONGOD;
const integration = fixtureBinary ? test : test.skip;

let fixturePath: string;
let processHandle: ChildProcess;
let client: MongoClient;
let exited: Promise<unknown>;

before(async () => {
    if (!fixtureBinary) return;
    assert.equal(process.env.NODE_ENV, "test");
    assert.equal(process.env.IS_BUILD, "true", "the application client must never connect");
    // Construct the URI ourselves. Ignore all configured MongoDB hosts, including localhost defaults.
    fixturePath = mkdtempSync("/private/tmp/cr-repotest-");
    const socket = join(fixturePath, "mongo.sock");
    const log = join(fixturePath, "mongo.log");
    processHandle = spawn(
        fixtureBinary,
        [
            "--bind_ip",
            socket,
            "--port",
            "0",
            "--unixSocketPrefix",
            fixturePath,
            "--dbpath",
            fixturePath,
            "--logpath",
            log,
            "--wiredTigerCacheSizeGB",
            "0.25",
        ],
        { stdio: "ignore", env: { PATH: "/usr/bin:/bin" } },
    );
    exited = once(processHandle, "exit");

    client = new MongoClient("mongodb://" + encodeURIComponent(socket) + "/circles_stage1a_test_repository_m2", {
        serverSelectionTimeoutMS: 1500,
        directConnection: true,
    });
    for (let tries = 0; tries < 120; tries += 1) {
        if (processHandle.exitCode !== null || processHandle.signalCode !== null) break;
        if (existsSync(socket)) {
            try {
                await client.db().command({ ping: 1 });
                const options = await client.db("admin").command({ getCmdLineOpts: 1 });
                assert.equal(options.parsed.net.bindIp, socket);
                assert.equal(options.parsed.net.port, 0);
                assert.equal(options.parsed.replication, undefined, "exercise standalone atomic writes");
                return;
            } catch (error) {
                if (error instanceof assert.AssertionError) throw error;
            }
        }
        await delay(50);
    }
    assert.fail(
        "The disposable MongoDB did not start. " + (existsSync(log) ? readFileSync(log, "utf8").slice(-1800) : ""),
    );
});

after(async () => {
    await client?.close();
    if (processHandle && processHandle.exitCode === null && processHandle.signalCode === null) {
        processHandle.kill();
        await exited;
    }
    if (fixturePath) rmSync(fixturePath, { recursive: true });
});

const admin = "did:admin";
const moderator = "did:moderator";
const member = "did:member";
const outsider = "did:outsider";

function fixture() {
    const suffix = new ObjectId().toHexString();
    const db = client.db("circles_stage1a_test_repository_m2");
    const documents = db.collection<RepositoryDocument>("documents_" + suffix);
    const media = db.collection<PrivateMedia>("media_" + suffix);
    const categories = db.collection<RepositoryCategory>("categories_" + suffix);
    const quotas = db.collection<RepositoryQuota>("quotas_" + suffix);
    const quota = createRepositoryQuotaStore(quotas);
    const circle: Circle = { _id: new ObjectId(), enabledModules: ["repository"], circleType: "circle" };
    const id = circle._id.toHexString();
    const other: Circle = { ...circle, _id: new ObjectId() };
    const foreignId = other._id.toHexString();
    const circles = new Map([
        [id, circle],
        [foreignId, other],
    ]);
    const roles = new Map([
        [admin, "admins"],
        [moderator, "moderators"],
        [member, "members"],
    ]);
    const time = { value: new Date("2026-12-11T09:00:00Z") };
    const visibility = {
        enabled: true,
        findCircle: async (circleId: string) => circles.get(circleId) ?? null,
        findMember: async (userDid: string, circleId: string): Promise<Member | null> =>
            roles.has(userDid) ? { userDid, circleId, userGroups: [roles.get(userDid)!] } : null,
        isBackendEnabled: () => visibility.enabled,
    };
    const authorize: typeof canAccessRepository = (did, circleId, operation) =>
        canAccessRepository(did, circleId, operation, visibility);
    const now = () => new Date(time.value);
    const catalog = createRepositoryCatalog({ documents, categories, media, authorize, now });

    const blobs = new Map<string, { bytes: Buffer; checksum: string }>();
    const hooks = {
        beforePut: async () => {},
        beforeStat: async () => {},
        afterPut: async () => {},
        ensure: async () => {},
        discard: async () => {},
        puts: 0,
    };
    const uploads = createRepositoryUploads({
        catalog,
        quota,
        documents,
        media,
        now,
        objects: {
            ensureBucket: async () => hooks.ensure(),
            put: async (record, bytes, checksum) => {
                hooks.puts++;
                await hooks.beforePut();
                blobs.set(record.objectKey, { bytes, checksum });
                await hooks.afterPut();
            },
            matches: async (record, checksum) => {
                await hooks.beforeStat();
                const entry = blobs.get(record.objectKey);
                return entry?.bytes.length === record.size && entry?.checksum === checksum;
            },
            discard: async (record) => {
                await hooks.discard();
                blobs.delete(record.objectKey);
            },
        },
    });

    function download(viewer: string, mediaId: string) {
        const handler = createPrivateMediaGetHandler({
            authenticate: async () => viewer,
            findRecord: (_id) => media.findOne({ _id }),
            findCircle: async () => assert.fail("Repository must not fall back to the generic route"),
            isMember: async () => assert.fail("Repository must not fall back to the generic route"),
            canReadRepositoryMedia: (did, record) =>
                canReadRepositoryMedia(did, record, {
                    ...visibility,
                    findDocument: (_id) => documents.findOne({ _id }),
                }),
            statObject: async (record) => {
                if (!blobs.has(record.objectKey)) throw new Error("Missing fixture");
            },
            getObject: async (record) => Readable.from([blobs.get(record.objectKey)!.bytes]),
        });
        return handler(new Request("http://localhost/private-media/" + mediaId), {
            params: Promise.resolve({ mediaId }),
        });
    }

    return {
        id,
        foreignId,
        circle,
        roles,
        time,
        visibility,
        documents,
        categories,
        media,
        quota,
        quotas,
        catalog,
        uploads,
        blobs,
        hooks,
        download,
    };
}

const request = () => ({ requestId: randomUUID() });
const sample = (value = "content", name = "reference.txt", type = "text/plain") => new File([value], name, { type });

test("upload forms accept one file and reject duplicate values", () => {
    const body = new FormData();
    body.append("requestId", randomUUID());
    body.append("file", sample());
    assert.equal(readRepositoryUploadForm(body).file.name, "reference.txt");
    body.append("file", sample());
    assert.throws(() => readRepositoryUploadForm(body), /Invalid/);
});

test("a reserved upload transport sends only one PUT, even if the SDK retries", () => {
    let requests = 0;
    const request = (() => {
        requests++;
    }) as unknown as typeof httpRequest;
    const transport = repositoryPutTransport(request);
    transport.request({ method: "GET" });
    transport.request({ method: "PUT" });
    assert.throws(() => transport.request({ method: "PUT" }), /reconciliation/);
    assert.equal(requests, 2);
});

integration("authorized bounded uploads cross-link private media and reject wrong scope, types and sizes", async () => {
    const f = fixture();
    const foreign = await f.catalog.createCategory(admin, f.foreignId, "Foreign");
    for (const actor of [undefined, member, outsider]) {
        await assert.rejects(f.uploads.upload(actor, f.id, sample(), request()), /unavailable/);
    }
    f.visibility.enabled = false;
    await assert.rejects(f.uploads.upload(admin, f.id, sample(), request()), /unavailable/);
    f.visibility.enabled = true;
    f.circle.enabledModules = [];
    await assert.rejects(f.uploads.upload(admin, f.id, sample(), request()), /unavailable/);
    f.circle.enabledModules = ["repository"];
    await assert.rejects(
        f.uploads.upload(moderator, f.id, sample(), { ...request(), categoryId: foreign.id }),
        /Category unavailable/,
    );
    await assert.rejects(f.uploads.upload(admin, f.id, sample("<html>", "fake.txt"), request()), /unsupported/);
    await assert.rejects(
        f.uploads.upload(admin, f.id, new File([Buffer.alloc(REPOSITORY_MAX_FILE_BYTES + 1)], "large.txt"), request()),
        /25 MiB/,
    );
    assert.equal(f.hooks.puts, 0);

    const category = await f.catalog.createCategory(moderator, f.id, "Reference");
    const uploaded = await f.uploads.upload(moderator, f.id, sample("café", "my notes.txt"), {
        ...request(),
        categoryId: category.id,
        description: "Summary",
    });
    const row = await f.catalog.get(member, f.id, uploaded.id);
    assert.equal(row.title, "my notes");
    assert.equal(row.size, 5);
    assert.equal(row.categoryId, category.id);
    assert.equal(row.description, "Summary");
    assert.match(row.downloadUrl!, /^\/private-media\/[a-f0-9]{24}$/);
    assert.ok(!("objectKey" in row) && !("bucket" in row));
    const response = await f.download(member, row.downloadUrl!.split("/").at(-1)!);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "café");
});

integration("standalone Mongo atomically stops simultaneous uploads above the allowance", async () => {
    const f = fixture();
    await f.quota.initialize(f.id);
    await f.quotas.updateOne({ _id: f.id }, { $set: { allowanceBytes: 10 } });
    const outcomes = await Promise.allSettled([
        f.uploads.upload(admin, f.id, sample("123456"), request()),
        f.uploads.upload(moderator, f.id, sample("abcdef"), request()),
    ]);
    assert.equal(outcomes.filter(({ status }) => status === "fulfilled").length, 1);
    assert.match(String(outcomes.find((result) => result.status === "rejected")?.reason), /quota/);
    assert.equal(f.hooks.puts, 1);
    assert.deepEqual(await f.uploads.usage(admin, f.id), {
        allowanceBytes: 10,
        activeBytes: 6,
        recycledBytes: 0,
        reservedBytes: 0,
        availableBytes: 4,
    });
    await assert.rejects(f.uploads.usage(moderator, f.id), /unavailable/);
});

integration("lost PUT acknowledgement stays charged and a matching retry publishes just once", async () => {
    const f = fixture();
    const key = request();
    f.hooks.afterPut = async () => {
        throw new Error("lost response");
    };
    await assert.rejects(f.uploads.upload(admin, f.id, sample(), key), /same request ID/);
    const pending = (await f.quota.get(f.id))!.uploads[0];
    assert.equal(pending.phase, "writing");
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    assert.deepEqual(await f.catalog.list(member, f.id, {}), { documents: [], hasMore: false });
    assert.equal((await f.download(member, pending.document.mediaId)).status, 404);

    const first = await f.uploads.upload(admin, f.id, sample(), key);
    const replay = await f.uploads.upload(admin, f.id, sample(), key);
    assert.deepEqual(replay, first);
    assert.equal(f.hooks.puts, 1);
    assert.equal(await f.documents.countDocuments(), 1);
    assert.equal(await f.media.countDocuments(), 1);
    assert.equal((await f.uploads.usage(admin, f.id)).activeBytes, 7);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 0);
    await assert.rejects(f.uploads.upload(admin, f.id, sample("replacement"), key), /already in use/);
});

integration("an interruption after media metadata is saved resumes without a duplicate write", async () => {
    const f = fixture();
    f.hooks.beforeStat = async () => {
        f.roles.delete(moderator);
    };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /unavailable/);
    const pending = (await f.quota.get(f.id))!.uploads[0];
    assert.equal(pending.phase, "publishing");
    assert.equal(await f.media.countDocuments(), 1);
    assert.equal(await f.documents.countDocuments(), 0);
    assert.equal((await f.download(member, pending.document.mediaId)).status, 404);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    f.hooks.beforeStat = async () => {};
    f.roles.set(moderator, "moderators");
    assert.deepEqual(await f.uploads.reconcile(admin, f.id), { expired: 0, recovered: 1, remaining: 0 });
    assert.equal(f.hooks.puts, 1);
    assert.equal((await f.catalog.get(member, f.id, pending.document._id.toHexString())).size, 7);
    assert.equal((await f.download(member, pending.document.mediaId)).status, 200);
});

integration("expiry releases a pre-PUT hold but leaves unresolved writes charged", async () => {
    const f = fixture();
    f.hooks.ensure = async () => {
        throw new Error("metadata unavailable before PUT");
    };
    await assert.rejects(f.uploads.upload(admin, f.id, sample(), request()), /before PUT/);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 0);
    f.hooks.ensure = async () => {};
    f.hooks.beforePut = async () => {
        throw new Error("PUT interrupted");
    };
    await assert.rejects(f.uploads.upload(admin, f.id, sample(), request()), /same request ID/);

    const unresolved = (await f.quota.get(f.id))!.uploads[0];
    const held = { ...unresolved.document, _id: new ObjectId(), mediaId: new ObjectId().toHexString() };
    assert.equal(
        await f.quota.reserve({
            ...unresolved,
            attemptId: new ObjectId().toHexString(),
            phase: "held",
            document: held,
            media: prepareRepositoryPrivateMedia(held),
        }),
        true,
    );
    f.time.value = new Date(f.time.value.getTime() + REPOSITORY_HOLD_MS + 1);
    assert.deepEqual(await f.uploads.reconcile(admin, f.id), { expired: 1, recovered: 0, remaining: 1 });
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    assert.equal((await f.quota.get(f.id))!.uploads[0].phase, "writing");
});

integration("failed object cleanup retains the charge until an administrator reconciles it", async () => {
    const f = fixture();
    f.hooks.afterPut = async () => {
        f.roles.delete(moderator);
    };
    f.hooks.discard = async () => {
        throw new Error("MinIO unavailable");
    };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /MinIO unavailable/);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    assert.equal((await f.quota.get(f.id))!.uploads[0].phase, "discarding");
    assert.equal(f.blobs.size, 1);
    f.hooks.discard = async () => {};
    assert.deepEqual(await f.uploads.reconcile(admin, f.id), { expired: 0, recovered: 1, remaining: 0 });
    assert.equal(f.blobs.size, 0);
    assert.equal((await f.uploads.usage(admin, f.id)).availableBytes, REPOSITORY_DEFAULT_STORAGE_BYTES);
});

integration("search filters accessible linked rows before pagination and protects Secret Circles", async () => {
    const f = fixture();
    f.circle.visibility = "secret";
    const category = await f.catalog.createCategory(admin, f.id, "Reference");
    const saved = await f.uploads.upload(admin, f.id, sample(), {
        ...request(),
        title: "Alpha",
        categoryId: category.id,
        description: "the note. literal",
    });
    const persisted = (await f.documents.findOne({ circleId: f.id, _id: new ObjectId(saved.id) }))!;
    await f.documents.insertOne({
        ...persisted,
        _id: new ObjectId(),
        mediaId: new ObjectId().toHexString(),
        title: "incomplete",
        createdAt: new Date(persisted.createdAt.getTime() + 1),
    });
    await f.documents.insertOne({
        ...persisted,
        _id: new ObjectId(),
        title: "reused media",
        createdAt: new Date(persisted.createdAt.getTime() + 2),
    });
    const page = await f.catalog.list(member, f.id, { limit: 1 });
    assert.deepEqual(
        page.documents.map(({ id }) => id),
        [saved.id],
    );
    assert.equal(page.hasMore, false);
    for (const search of ["alpha", "reference.txt", "note. literal"]) {
        const results = await f.catalog.list(member, f.id, { search, categoryId: category.id, sort: "title" });
        assert.equal(results.documents[0].id, saved.id);
    }
    assert.deepEqual(await f.catalog.list(member, f.id, { search: ".*" }), { documents: [], hasMore: false });
    await assert.rejects(f.catalog.list(outsider, f.id, { search: "alpha" }), /unavailable/);
    await assert.rejects(f.catalog.get(member, f.foreignId, saved.id), /unavailable/);
    f.roles.delete(member);
    await assert.rejects(f.catalog.list(member, f.id, {}), /unavailable/);
    assert.equal((await f.download(member, persisted.mediaId)).status, 404);
});

integration("category uniqueness and removal preserve documents and stay within the circle", async () => {
    const f = fixture();
    const duplicates = await Promise.allSettled([
        f.catalog.createCategory(moderator, f.id, "Guides"),
        f.catalog.createCategory(admin, f.id, "guides "),
    ]);
    const match = duplicates.find((result) => result.status === "fulfilled")!;
    assert.equal(duplicates.filter((result) => result.status === "fulfilled").length, 1);
    assert.match(String(duplicates.find((result) => result.status === "rejected")?.reason), /already exists/);

    const category = match.value;
    const foreign = await f.catalog.createCategory(admin, f.foreignId, "Guides");
    const doc = await f.uploads.upload(moderator, f.id, sample(), { ...request(), categoryId: category.id });
    await assert.rejects(f.catalog.edit(moderator, f.id, doc.id, { categoryId: foreign.id }), /Category unavailable/);
    await assert.rejects(f.catalog.deleteCategory(moderator, f.id, foreign.id), /Category unavailable/);
    for (const hiddenId of [category.id, new ObjectId().toHexString()]) {
        await assert.rejects(f.catalog.deleteCategory(outsider, f.id, hiddenId), {
            message: "Repository unavailable.",
        });
    }
    await assert.rejects(f.catalog.deleteCategory(member, f.id, category.id), /unavailable/);
    await f.catalog.edit(moderator, f.id, doc.id, { title: "Updated" });
    await f.catalog.renameCategory(moderator, f.id, category.id, "Renamed");
    await f.catalog.deleteCategory(moderator, f.id, category.id);
    await f.catalog.deleteCategory(moderator, f.id, category.id);
    assert.equal(await f.documents.countDocuments({ circleId: f.id }), 1);
    const row = await f.catalog.get(member, f.id, doc.id);
    assert.equal(row.title, "Updated");
    assert.equal(row.categoryId, null);
    assert.equal((await f.catalog.listCategories(admin, f.foreignId, {})).categories[0].id, foreign.id);
});

integration(
    "recycle blocks metadata and direct bytes; restore keeps identity and cannot overtake a purge claim",
    async () => {
        const f = fixture();
        const category = await f.catalog.createCategory(admin, f.id, "Temporary");
        const document = await f.uploads.upload(admin, f.id, sample(), { ...request(), categoryId: category.id });
        const mediaId = (await f.documents.findOne({ _id: new ObjectId(document.id) }))!.mediaId;
        await assert.rejects(f.catalog.recycle(moderator, f.id, document.id), /unavailable/);
        await f.catalog.recycle(admin, f.id, document.id);
        assert.equal((await f.download(member, mediaId)).status, 404);
        await assert.rejects(f.catalog.get(member, f.id, document.id), /unavailable/);
        await assert.rejects(f.catalog.listRecycled(moderator, f.id, {}), /unavailable/);
        assert.deepEqual(await f.uploads.usage(admin, f.id), {
            allowanceBytes: REPOSITORY_DEFAULT_STORAGE_BYTES,
            activeBytes: 0,
            recycledBytes: 7,
            reservedBytes: 0,
            availableBytes: REPOSITORY_DEFAULT_STORAGE_BYTES - 7,
        });
        const recycle = (await f.catalog.listRecycled(admin, f.id, {})).documents[0];
        assert.equal(recycle.purgeAfter?.getTime(), f.time.value.getTime() + REPOSITORY_RETENTION_MS);
        assert.ok(!("downloadUrl" in recycle));
        await assert.rejects(f.catalog.restore(moderator, f.id, document.id), /unavailable/);
        await f.catalog.deleteCategory(moderator, f.id, category.id);
        await f.catalog.restore(admin, f.id, document.id);
        assert.equal((await f.catalog.get(member, f.id, document.id)).categoryId, null);
        assert.equal((await f.download(member, mediaId)).status, 200);

        await f.catalog.recycle(admin, f.id, document.id);
        const current = (await f.documents.findOne({ _id: new ObjectId(document.id) }))!;
        assert.equal(current.lifecycle.state, "recycled");
        f.time.value = new Date(f.time.value.getTime() + REPOSITORY_RETENTION_MS + 1);
        await assert.rejects(f.catalog.restore(admin, f.id, document.id), /unavailable/);
        f.time.value = new Date(f.time.value.getTime() - REPOSITORY_RETENTION_MS);
        await f.documents.updateOne(
            { _id: new ObjectId(document.id) },
            {
                $set: {
                    lifecycle: {
                        ...current.lifecycle,
                        state: "purging",
                        purgeAfter: recycle.purgeAfter,
                        claimedAt: f.time.value,
                        claimId: new ObjectId().toHexString(),
                    },
                },
            },
        );
        await assert.rejects(f.catalog.restore(admin, f.id, document.id), /unavailable/);
        assert.equal((await f.download(member, mediaId)).status, 404);
        assert.equal((await f.uploads.usage(admin, f.id)).recycledBytes, 7);
    },
);
