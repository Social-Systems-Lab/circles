import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { request as httpRequest } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { runInNewContext } from "node:vm";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient, ObjectId } from "mongodb";
import { createRepositoryUploadHandler } from "@/app/api/repository/[circleId]/upload/handler";
import { createPrivateMediaGetHandler } from "@/app/private-media/[mediaId]/handler";
import type { Circle, Member, PrivateMedia } from "@/models/models";
import type { RepositoryCategory, RepositoryDocument } from "@/models/repository";
import { confirmRepositoryObjectRemoval, prepareRepositoryPrivateMedia, repositoryPutTransport } from "./private-media";
import { createRepositoryPurge } from "./repository-purge";
import { canAccessRepository, canReadRepositoryMedia } from "./repository-access";
import { createRepositoryCatalog } from "./repository-catalog";
import { getUserGroupSettingsChanges, saveCircleAccessSettings } from "./circle-access-settings";
import {
    createRepositoryPublication, clearStaleRepositoryMemberPublication, repositoryPublicationIdle,
} from "./repository-publication";
import { deleteCircle } from "./circle";
import { beginRepositoryCircleDeletion } from "./repository-circle-deletion";
import { clearRepositoryCategoriesForDeletion } from "./repository-category-cleanup";
import type { RepositoryMediaRow } from "./repository-media-publication";
import { setVerificationCirclePublishStatus } from "./verification-workflow";
import { REPOSITORY_MAX_FILE_BYTES } from "./repository-file-policy";
import { officeExamples, officeExamplesList, officeTestEntries, officeTestZip } from "./repository-office-fixtures";
import {
    createRepositoryQuotaStore,
    REPOSITORY_DEFAULT_STORAGE_BYTES,
    MAX_DELETION_WORKERS,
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
        { stdio: "ignore", env: { PATH: "/usr/bin:/bin", NODE_ENV: "test" } },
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
    const circleRecords = db.collection<Circle>("circles_" + suffix);
    const memberRecords = db.collection<Member>("members_" + suffix);
    const rawPublication = createRepositoryPublication(circleRecords, memberRecords, documents, media);
    const quota = createRepositoryQuotaStore(quotas, documents, media);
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
    const catalog = createRepositoryCatalog({ documents, categories, media, quota, authorize, now });

    const blobs = new Map<string, { bytes: Buffer; checksum: string }>();
    const hooks = {
        beforePut: async () => {},
        beforeStat: async () => {},
        afterPut: async () => {},
        ensure: async () => {},
        discard: async () => {},
        puts: 0,
    };
    const objects: NonNullable<Parameters<typeof createRepositoryUploads>[0]["objects"]> = {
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
            discard: async (record, checksum) => {
                await hooks.discard();
                const stored = blobs.get(record.objectKey);
                if (stored && checksum !== undefined && stored.checksum !== checksum) {
                    throw new Error("Repository object checksum changed.");
                }
                blobs.delete(record.objectKey);
            },
    };
    const seeded = Promise.all([
        circleRecords.insertMany([{ ...circle }, { ...other }]),
        memberRecords.insertMany([id, foreignId].flatMap((circleId) =>
            [...roles].map(([userDid, group]) => ({ circleId, userDid, userGroups: [group] })),
        )),
    ]);
    const publication = {
        ...rawPublication,
        async acquire(...args: Parameters<typeof rawPublication.acquire>) {
            await seeded;
            return rawPublication.acquire(...args);
        },
    };
    const uploads = createRepositoryUploads({ catalog, quota, documents, media, publication, now, objects });
    const findCircle = (circleId: ObjectId) => visibility.findCircle(circleId.toHexString());
    const purge = createRepositoryPurge({ catalog, quota, documents, media, now, objects, findCircle });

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
        circleRecords,
        memberRecords,
        publication,
        seeded,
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
        purge,
        findCircle,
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

integration("rejected Office files create no storage calls, media, documents or quota ledger", async () => {
    const f = fixture();
    f.hooks.ensure = async () => assert.fail("Rejected uploads must not prepare storage.");
    const generic = officeTestZip([{ path: "example.txt", content: "Synthetic note" }]);
    const valid = officeTestZip(officeTestEntries("docx"));
    for (const [name, content, type] of [
        ["generic.docx", generic, officeExamples.docx.mime],
        ["mismatch.xlsx", valid, officeExamples.xlsx.mime],
        ["macro.docm", valid, "application/vnd.ms-word.document.macroEnabled.12"],
        ["broken.docx", valid.subarray(0, valid.length - 1), officeExamples.docx.mime],
    ] as const) {
        await assert.rejects(
            f.uploads.upload(admin, f.id, new File([new Uint8Array(content)], name, { type }), request()),
            /Invalid or unsupported Repository file/,
        );
    }
    assert.equal(f.hooks.puts, 0);
    assert.equal(f.blobs.size, 0);
    assert.equal(await f.documents.countDocuments(), 0);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 0);
    assert.equal(await f.quotas.countDocuments(), 0);
});

const repositoryCsp = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'";

async function checkDownload(
    f: ReturnType<typeof fixture>,
    name: string,
    bytes: Buffer,
    mime: string,
    disposition: "attachment" | "inline",
) {
    const file = new File([new Uint8Array(bytes)], name, { type: "application/octet-stream" });
    const saved = await f.uploads.upload(moderator, f.id, file, request());
    const row = await f.catalog.get(member, f.id, saved.id);
    assert.equal(row.contentType, mime);
    assert.match(row.downloadUrl, /^\/private-media\/[a-f0-9]{24}$/);
    const mediaId = row.downloadUrl.split("/").at(-1)!;
    assert.equal((await f.download(outsider, mediaId)).status, 404);
    const response = await f.download(member, mediaId);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Security-Policy"), repositoryCsp);
    assert.equal(response.headers.get("Content-Type"), disposition === "inline" ? mime : "application/octet-stream");
    assert.equal(response.headers.get("Content-Disposition"), disposition + "; filename*=UTF-8''" + name);
    assert.equal(response.headers.get("Content-Length"), String(bytes.length));
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await f.documents.findOne({ _id: new ObjectId(saved.id) }))?.contentType, mime);
    assert.equal((await f.media.findOne({ _id: new ObjectId(mediaId) }))?.contentType, mime);
    assert.equal((await f.catalog.get(member, f.id, saved.id)).contentType, mime);
}

integration("Office downloads are sandboxed binary attachments with canonical catalogue MIME types", async () => {
    const f = fixture();
    let used = 0;
    for (const format of officeExamplesList) {
        const bytes = officeTestZip(officeTestEntries(format));
        await checkDownload(f, "Synthetic." + format, bytes, officeExamples[format].mime, "attachment");
        used += bytes.length;
    }
    assert.equal((await f.uploads.usage(admin, f.id)).activeBytes, used);
});

integration("PDF, TXT and CSV downloads are sandboxed binary attachments", async () => {
    const f = fixture();
    const source = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
    const pdf = Buffer.from(
        source +
            "xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \n" +
            "trailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n" +
            source.length +
            "\n%%EOF\n",
    );
    await checkDownload(f, "report.pdf", pdf, "application/pdf", "attachment");
    await checkDownload(f, "notes.txt", Buffer.from("Café"), "text/plain", "attachment");
    await checkDownload(f, "data.csv", Buffer.from("a,b\r\n1,2\r\n"), "text/csv", "attachment");
});

integration("validated JPEG, PNG, WebP and GIF files retain their raster MIME types inline", async () => {
    const f = fixture();
    const { default: sharp } = await import("sharp");
    for (const format of ["jpeg", "png", "webp", "gif"] as const) {
        const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#123456" } })
            .toFormat(format)
            .toBuffer();
        await checkDownload(f, "preview." + format, image, "image/" + format, "inline");
    }
});

integration("recycled and permanently deleted downloads match an unauthorized response exactly", async () => {
    const f = fixture();
    const { id } = await f.uploads.upload(admin, f.id, sample(), request());
    const { mediaId } = (await f.documents.findOne({ _id: new ObjectId(id) }))!;
    const denial = async (viewer: string) => {
        const response = await f.download(viewer, mediaId);
        assert.equal(response.status, 404);
        assert.equal(await response.text(), "Not found");
        assert.deepEqual(Object.fromEntries(response.headers), {
            "cache-control": "private, no-store",
            "content-type": "text/plain;charset=UTF-8",
        });
    };
    await denial(outsider);
    await f.catalog.recycle(admin, f.id, id);
    await denial(member);
    assert.equal((await f.purge.permanentlyDelete(admin, f.id, id)).status, "deleted");
    await denial(admin);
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

function uploadEndpoint(f: ReturnType<typeof fixture>) {
    const post = createRepositoryUploadHandler({
        authenticate: async () => moderator,
        authorize: (did, circleId, operation) => canAccessRepository(did, circleId, operation, f.visibility),
        upload: f.uploads.upload,
    });
    return (file: File, requestId: string, title: string) => {
        const body = new FormData();
        body.set("requestId", requestId);
        body.set("file", file);
        body.set("title", title);
        const origin = "http://127.0.0.1:1";
        const request = new Request(origin + "/api/repository/" + f.id + "/upload", {
            method: "POST",
            headers: { origin },
            body,
        });
        return post(request, { params: Promise.resolve({ circleId: f.id }) });
    };
}

integration("permission revoked while receiving a file prevents quota and storage changes", async () => {
    const f = fixture();
    const handle = createRepositoryUploadHandler({
        authenticate: async () => moderator,
        authorize: (did, id, operation) => canAccessRepository(did, id, operation, f.visibility),
        upload: f.uploads.upload,
    });
    const data = new FormData();
    data.set("requestId", randomUUID());
    data.set("file", sample());
    const origin = "http://127.0.0.1:1";
    const encoded = new Response(data);
    const body = new ReadableStream({
        async pull(controller) {
            f.circle.accessRules = { repository: { view: [] } };
            controller.enqueue(new Uint8Array(await encoded.arrayBuffer()));
            controller.close();
        },
    }, { highWaterMark: 0 });
    const options = {
        method: "POST", body, duplex: "half",
        headers: { origin, "content-type": encoded.headers.get("content-type")! },
    };
    const request = new Request(origin + "/api/repository/" + f.id + "/upload", options);
    assert.equal((await handle(request, { params: Promise.resolve({ circleId: f.id }) })).status, 404);
    assert.equal(request.bodyUsed, true);
    assert.equal(f.hooks.puts, 0);
    assert.equal(await f.quotas.countDocuments(), 0);
    assert.equal(await f.documents.countDocuments(), 0);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 0);
});

integration("upload permission revoked during the object write prevents publication", async () => {
    const f = fixture();
    f.hooks.afterPut = async () => {
        f.circle.accessRules = { repository: { upload: [] } };
    };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /unavailable/);
    assert.equal(f.hooks.puts, 1);
    assert.equal(await f.documents.countDocuments({ "lifecycle.state": { $ne: "rejected" } }), 0);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 0);
    assert.equal((await f.uploads.usage(admin, f.id)).availableBytes, REPOSITORY_DEFAULT_STORAGE_BYTES);
});

integration("custom groups can upload or manage independently, and a saved view change revokes direct URLs", async () => {
    const f = fixture();
    f.circle.userGroups = [{ handle: "editors", name: "Editors", title: "Editor", description: "", accessLevel: 400 }];
    f.roles.set(member, "editors");
    f.circle.accessRules = { repository: { view: ["editors"], upload: ["editors"], manage_catalog: [] } };
    const folder = await f.catalog.createCategory(admin, f.id, "Reference");
    const id = (await f.uploads.upload(member, f.id, sample(), { ...request(), categoryId: folder.id })).id;
    const document = await f.catalog.get(member, f.id, id);
    const mediaId = document.downloadUrl.split("/").pop()!;
    assert.equal((await f.download(member, mediaId)).status, 200);
    await assert.rejects(f.catalog.edit(member, f.id, id, { title: "Edited" }), /unavailable/);
    await assert.rejects(f.catalog.createCategory(member, f.id, "Denied"), /unavailable/);

    f.circle.accessRules.repository = { view: ["editors"], upload: [], manage_catalog: ["editors"] };
    await f.catalog.edit(member, f.id, id, { title: "Edited" });
    await assert.rejects(f.uploads.upload(member, f.id, sample(), request()), /unavailable/);
    await assert.rejects(f.catalog.recycle(member, f.id, id), /unavailable/);
    await assert.rejects(f.uploads.reconcile(member, f.id), /unavailable/);

    f.circle.accessRules.repository.view = [];
    await assert.rejects(f.catalog.list(member, f.id, {}), /unavailable/);
    await assert.rejects(f.catalog.listCategories(member, f.id, {}), /unavailable/);
    await assert.rejects(f.catalog.edit(member, f.id, id, { title: "Revoked" }), /unavailable/);
    assert.equal((await f.download(member, mediaId)).status, 404);
    assert.equal((await f.download(admin, mediaId)).status, 200);
});

integration("the endpoint validates, stores and charges 10, 11 and 25 MiB uploads", async () => {
    const f = fixture();
    const send = uploadEndpoint(f);
    let total = 0;
    for (const size of [10, 11, 25]) {
        const bytes = size * 1024 * 1024;
        const file = new File([Buffer.alloc(bytes, 65)], "notes.txt", { type: "text/plain" });
        const response = await send(file, randomUUID(), "Notes");
        assert.equal(response.status, 200);
        total += bytes;
        assert.equal((await f.uploads.usage(admin, f.id)).activeBytes, total);
    }
    assert.equal(f.hooks.puts, 3);
    assert.equal(f.blobs.size, 3);
    assert.equal(await f.documents.countDocuments(), 3);
});

integration("the upload endpoint rechecks metadata and recovers a lost PUT response with the same request ID", async () => {
    const f = fixture();
    const post = uploadEndpoint(f);
    const requestId = randomUUID();
    const send = (title: string) => post(sample(), requestId, title);
    f.roles.delete(moderator);
    assert.equal((await send("Notes")).status, 404);
    f.roles.set(moderator, "moderators");
    assert.equal((await send("x".repeat(201))).status, 400);
    assert.equal(await f.quotas.countDocuments(), 0);
    assert.equal(f.hooks.puts, 0);

    f.hooks.afterPut = async () => {
        throw new Error("Synthetic lost acknowledgement");
    };
    const pending = await send("Notes");
    assert.equal(pending.status, 400);
    assert.match((await pending.json()).message, /same request ID/);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    const retry = await send("Notes");
    assert.equal(retry.status, 200);
    const result = await retry.json();
    assert.equal(result.ok, true);
    assert.deepEqual(await (await send("Notes")).json(), result);
    assert.equal((await send("Changed")).status, 400);
    assert.equal(f.hooks.puts, 1);
    assert.equal(await f.documents.countDocuments(), 1);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 1);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 0);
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
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 1);
    assert.equal((await f.uploads.usage(admin, f.id)).activeBytes, 7);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 0);
    await assert.rejects(f.uploads.upload(admin, f.id, sample("replacement"), key), /already in use/);
});

integration("an interruption after media metadata is saved resumes without a duplicate write", async () => {
    const f = fixture();
    const activate = f.publication.activate;
    f.publication.activate = async () => { throw new Error("Publication interrupted"); };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /Publication interrupted/);
    const pending = (await f.quota.get(f.id))!.uploads[0];
    assert.equal(pending.phase, "publishing");
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 1);
    assert.equal(await f.documents.countDocuments({ "lifecycle.state": "active" }), 0);
    assert.ok(await f.publication.getStage(pending));
    assert.equal((await f.download(member, pending.document.mediaId)).status, 404);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    f.publication.activate = activate;
    assert.deepEqual(await f.uploads.reconcile(admin, f.id), { expired: 0, recovered: 1, remaining: 0 });
    assert.equal(f.hooks.puts, 1);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 1);
    assert.equal((await f.catalog.get(member, f.id, pending.document._id.toHexString())).size, 7);
    assert.equal((await f.download(member, pending.document.mediaId)).status, 200);
});

integration("a committed revocation before the publication guard rejects and reconciles even legacy media metadata", async () => {
    const f = fixture();
    await f.seeded;
    f.hooks.beforeStat = async () => {
        f.hooks.beforeStat = async () => {};
        const pending = (await f.quota.get(f.id))!.uploads[0];
        await f.media.insertOne(pending.media);
        const version = await saveCircleAccessSettings(f.circle, admin, { "accessRules.repository.upload": [] }, f.circleRecords);
        assert.ok(version);
        f.circle.accessRules = { repository: { upload: [] } };
        f.hooks.discard = async () => { throw new Error("Object deletion unavailable"); };
    };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /Object deletion unavailable/);
    assert.equal(await f.documents.countDocuments({ "lifecycle.state": "active" }), 0);
    assert.equal((await f.quota.get(f.id))?.uploads[0].phase, "discarding");
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    f.hooks.discard = async () => {};
    f.time.value = new Date(f.time.value.getTime() + REPOSITORY_HOLD_MS + 1);
    const summary = await f.uploads.runReconciliationBatch(f.findCircle);
    assert.equal(summary.recovered, 1);
    assert.equal(summary.pending, 0);
    assert.equal(await f.documents.countDocuments({ "lifecycle.state": { $ne: "rejected" } }), 0);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 0);
    assert.equal(f.blobs.size, 0);
    assert.equal((await f.uploads.usage(admin, f.id)).availableBytes, REPOSITORY_DEFAULT_STORAGE_BYTES);
});

integration("publication serializes document activation against rule and member changes", async () => {
    const f = fixture();
    const activate = f.publication.activate;
    f.publication.activate = async (...args) => {
        const saved = await saveCircleAccessSettings(f.circle, admin, { "accessRules.repository.upload": [] }, f.circleRecords);
        assert.equal(saved, null);
        await assert.rejects(
            clearStaleRepositoryMemberPublication(f.circleRecords, f.memberRecords, f.id, moderator, f.publication.recoverCircle),
            /finalized/,
        );
        return activate(...args);
    };
    await f.uploads.upload(moderator, f.id, sample(), request());
    assert.equal(await f.documents.countDocuments(), 1);
    assert.ok(await saveCircleAccessSettings(f.circle, admin, { "accessRules.repository.upload": [] }, f.circleRecords));
    await clearStaleRepositoryMemberPublication(f.circleRecords, f.memberRecords, f.id, moderator, f.publication.recoverCircle);
});

async function expirePublication(f: ReturnType<typeof fixture>) {
    assert.equal((await f.circleRecords.updateOne(
        { _id: f.circle._id, "repositoryPublishing.token": { $exists: true } },
        { $set: { "repositoryPublishing.expiresAt": new Date(0) } },
    )).matchedCount, 1);
}

integration("an abandoned lease can be fenced without object or quota access and the stale worker cannot publish", async () => {
    const f = fixture();
    const activate = f.publication.activate;
    let reached!: () => void;
    let resume!: () => void;
    const staged = new Promise<void>((resolve) => { reached = resolve; });
    const continueWorker = new Promise<void>((resolve) => { resume = resolve; });
    f.publication.activate = async (...args) => {
        reached();
        await continueWorker;
        return activate(...args);
    };
    const upload = f.uploads.upload(moderator, f.id, sample(), request());
    const denied = assert.rejects(upload, /unavailable/);
    await Promise.race([staged, upload.then(() => assert.fail("Upload became visible before activation"))]);
    try {
        f.hooks.beforeStat = async () => { throw new Error("Storage unavailable"); };
        await expirePublication(f);
        // A member mutation reclaims the lease directly, without running storage reconciliation.
        await clearStaleRepositoryMemberPublication(
            f.circleRecords, f.memberRecords, f.id, moderator, f.publication.recoverCircle,
        );
        const removal = await f.memberRecords.deleteOne({
            circleId: f.id, userDid: moderator, repositoryPublishing: { $exists: false },
        });
        assert.equal(removal.deletedCount, 1);
        assert.ok(await saveCircleAccessSettings(f.circle, admin, { "accessRules.repository.upload": [] }, f.circleRecords));
        assert.equal((await f.circleRecords.updateOne(
            { _id: f.circle._id, ...repositoryPublicationIdle }, { $set: { moderationStatus: "paused" } },
        )).matchedCount, 1);
        assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    } finally {
        resume();
    }
    await denied;
    assert.equal(await f.documents.countDocuments({ "lifecycle.state": "active" }), 0);
    const pending = (await f.quota.get(f.id))!.uploads[0];
    assert.ok(await f.publication.getStage(pending));
    assert.equal((await f.download(member, pending.document.mediaId)).status, 404);
});

for (const outcome of ["missing", "mismatched"] as const) {
    integration(`independent lease recovery allows revocation with a ${outcome} stored object`, async () => {
        const f = fixture();
        f.hooks.afterPut = async () => { throw new Error("Acknowledgement lost"); };
        await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /same request ID/);
        const attempt = (await f.quota.get(f.id))!.uploads[0];
        await f.quota.transition(attempt, "writing", "publishing");
        const lease = (await f.publication.acquire(attempt))!;
        assert.ok(await f.publication.lockUploader(f.id, lease));
        if (outcome === "missing") f.blobs.delete(attempt.media.objectKey);
        else f.blobs.get(attempt.media.objectKey)!.checksum = "f".repeat(64);

        await expirePublication(f);
        await f.publication.recoverExpired();
        assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
        assert.equal(await f.publication.activate(attempt, lease), false);
        assert.ok(await saveCircleAccessSettings(f.circle, admin, { "accessRules.repository.upload": [] }, f.circleRecords));
        f.circle.accessRules = { repository: { upload: [] } };
        const reconciled = await f.uploads.reconcile(admin, f.id);
        assert.equal((await f.quota.get(f.id))?.chargedBytes, outcome === "missing" ? 0 : 7);
        assert.equal(reconciled.remaining, outcome === "missing" ? 0 : 1);
        assert.equal(f.blobs.has(attempt.media.objectKey), outcome === "mismatched");
        assert.equal(await f.documents.countDocuments({ "lifecycle.state": "active" }), 0);
    });
}

integration("verification cannot demote a Circle during live publication and fences an expired worker before demotion", async () => {
    const f = fixture();
    f.hooks.afterPut = async () => { throw new Error("Acknowledgement lost"); };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /same request ID/);
    const attempt = (await f.quota.get(f.id))!.uploads[0];
    await f.quota.transition(attempt, "writing", "publishing");
    const lease = (await f.publication.acquire(attempt))!;
    assert.ok(await f.publication.lockUploader(f.id, lease));

    const rejectCircle = () => setVerificationCirclePublishStatus(f.id, "draft", f.circleRecords, f.publication.recoverCircle);
    await assert.rejects(rejectCircle(), /finalized/);
    assert.equal((await f.circleRecords.findOne({ _id: f.circle._id }))?.publishStatus, undefined);
    await expirePublication(f);
    await rejectCircle();
    f.circle.publishStatus = (await f.circleRecords.findOne({ _id: f.circle._id }))?.publishStatus;
    assert.equal(f.circle.publishStatus, "draft");
    assert.equal(await f.publication.activate(attempt, lease), false);
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /unavailable/);
    assert.equal(await f.documents.countDocuments({ "lifecycle.state": "active" }), 0);
});

async function circleDeletionFixture(f: ReturnType<typeof fixture>) {
    await f.seeded;
    const calls: string[] = [];
    const dependencies: NonNullable<Parameters<typeof deleteCircle>[1]> = {
        getCircle: () => f.circleRecords.findOne({ _id: f.circle._id }),
        beginRepositoryDeletion: (circleId) => beginRepositoryCircleDeletion(circleId, {
            documents: f.documents, categories: f.categories, media: f.media, quota: f.quota, now: () => f.time.value,
        }),
        deleteCircleDocument: async (filter) => {
            calls.push("delete Circle");
            return f.circleRecords.deleteOne(filter);
        },
        deleteMembers: async () => { calls.push("delete members"); },
        deleteMembershipRequests: async () => { calls.push("delete requests"); },
        findFeeds: async () => [],
        deleteFeeds: async () => { calls.push("delete feeds"); },
        deletePosts: async () => { calls.push("delete posts"); },
        deleteChatRooms: async () => { calls.push("delete chat"); },
        vectorCleanup: {
            deleteCircleVectors: async () => { calls.push("delete vectors"); },
            assertCircleVectorsAbsent: async () => { calls.push("verify vectors"); },
            purgeDerivedVectors: async () => { calls.push("delete derived vectors"); },
        },
    };
    return { calls, dependencies, run: () => deleteCircle(f.id, dependencies) };
}

integration("Circle deletion is blocked by active, recycled and unsettled Repository records even with the module disabled", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const uploaded = await f.uploads.upload(moderator, f.id, sample(), request());
    const id = new ObjectId(uploaded.id);
    const checkBlocked = async () => {
        f.circle.enabledModules = [];
        f.visibility.enabled = false;
        await f.circleRecords.updateOne({ _id: f.circle._id }, { $set: { enabledModules: [] } });
        await assert.rejects(deletion.run(), /Repository documents, categories or storage obligations/);
        assert.deepEqual(deletion.calls, []);
        assert.equal((await f.quota.get(f.id))?.circleDeletion, undefined);
        f.circle.enabledModules = ["repository"];
        f.visibility.enabled = true;
    };
    await checkBlocked();
    await assert.rejects(deleteCircle(f.id.toUpperCase(), deletion.dependencies), /Repository documents, categories or storage obligations/);
    assert.deepEqual(deletion.calls, []);
    const mediaId = (await f.documents.findOne({ _id: id }))!.mediaId;
    const oldMedia = (await f.media.findOne({ _id: new ObjectId(mediaId) }))!;
    await f.catalog.recycle(admin, f.id, uploaded.id);
    await checkBlocked();
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    assert.equal(f.blobs.size, 1);
    assert.equal((await f.purge.permanentlyDelete(admin, f.id, uploaded.id)).status, "deleted");

    // A purge can confirm object removal and then be interrupted before accounting finishes.
    await f.documents.updateOne({ _id: id }, { $set: { quotaPendingBytes: 7 } });
    await checkBlocked();
    await f.documents.updateOne({ _id: id }, { $unset: { quotaPendingBytes: "" } });
    await f.quotas.updateOne({ _id: f.id }, { $set: { "purgeReceipt.released": false } });
    await checkBlocked();
    await f.quotas.updateOne({ _id: f.id }, { $set: { "purgeReceipt.released": true } });
    await f.media.insertOne({ ...oldMedia, _id: new ObjectId() });
    await checkBlocked();
    await f.media.deleteOne({ circleId: f.id, storageClass: "private" });
    await f.media.insertOne({ ...oldMedia, _id: new ObjectId(), circleId: f.foreignId, resourceType: "circle" });
    await checkBlocked();
    await f.media.deleteOne({ circleId: f.foreignId, storageClass: "private" });

    // A charge without matching metadata is unresolved too.
    await f.quotas.updateOne({ _id: f.id }, { $set: { chargedBytes: 7 } });
    await checkBlocked();
    await f.quotas.updateOne({ _id: f.id }, { $set: { chargedBytes: 0 } });
    await deletion.run();
    assert.equal(await f.circleRecords.findOne({ _id: f.circle._id }), null);
    assert.ok((await f.quota.get(f.id))?.circleDeletion);
});

integration("an existing upload reservation prevents deletion before vectors or Circle data are touched", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    f.hooks.afterPut = async () => { throw new Error("Acknowledgement lost"); };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /same request ID/);
    await assert.rejects(deletion.run(), /Repository documents, categories or storage obligations/);
    assert.deepEqual(deletion.calls, []);
    const pending = (await f.quota.get(f.id))!;
    assert.equal(pending.uploads[0].phase, "writing");
    assert.equal(pending.chargedBytes, 7);
    assert.equal(pending.circleDeletion, undefined);
    assert.equal(f.blobs.size, 1);
});

integration("deletion wins atomically against an upload already authorized before its reservation write", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    let reached!: () => void;
    let proceed!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const resume = new Promise<void>((resolve) => { proceed = resolve; });
    const reserve = f.quota.reserve;
    f.quota.reserve = async (upload) => {
        reached();
        await resume;
        return reserve(upload);
    };
    const uploading = f.uploads.upload(moderator, f.id, sample(), request());
    const blockedUpload = assert.rejects(uploading, /deletion is in progress/);
    await Promise.race([waiting, uploading]);
    try {
        await deletion.run();
    } finally {
        proceed();
    }
    await blockedUpload;
    assert.equal(f.hooks.puts, 0);
    const ledger = (await f.quota.get(f.id))!;
    assert.equal(ledger.chargedBytes, 0);
    assert.deepEqual(ledger.uploads, []);
    assert.ok(ledger.circleDeletion);
});

integration("a vector failure reopens a clean Repository and preserves the existing Circle deletion retry", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const assertVectors = deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent;
    deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent = async () => { throw new Error("Vector check failed"); };
    await assert.rejects(deletion.run(), /Vector check failed/);
    assert.deepEqual(deletion.calls, ["delete vectors"]);
    assert.ok(await f.circleRecords.findOne({ _id: f.circle._id }));
    assert.equal((await f.quota.get(f.id))?.circleDeletion, undefined);
    deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent = assertVectors;
    await deletion.run();
    assert.equal(await f.circleRecords.findOne({ _id: f.circle._id }), null);
});

integration("failed takeover reopens uploads and fences an earlier deletion that never entered", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const first = await deletion.dependencies.beginRepositoryDeletion(f.id);
    await assert.rejects(deletion.run(), /in progress/);
    assert.deepEqual(deletion.calls, []);
    f.time.value = new Date(f.time.value.getTime() + 61_000);

    deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent = async () => { throw new Error("Vector check failed"); };
    await assert.rejects(deletion.run(), /Vector check failed/);
    assert.equal(await first.enter(), false);
    assert.equal((await f.quota.get(f.id))?.circleDeletion, undefined);
    await f.uploads.upload(moderator, f.id, sample(), request());
});

integration("an explicit resume fences a live preflight but keeps uncertain destructive work closed", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const preflight = await deletion.dependencies.beginRepositoryDeletion(f.id);
    assert.equal(await f.quota.resumeCircleUploads(f.id), true);
    assert.equal(await preflight.enter(), false);

    const earlierWorker = await deletion.dependencies.beginRepositoryDeletion(f.id);
    assert.equal(await earlierWorker.enter(), true);
    f.time.value = new Date(f.time.value.getTime() + 61_000);
    const assertVectors = deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent;
    deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent = async () => { throw new Error("Vector check failed"); };
    await assert.rejects(deletion.run(), /Vector check failed/);
    assert.equal(await f.quota.resumeCircleUploads(f.id), false);
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /deletion is in progress/);
    await earlierWorker.abandon();
    assert.equal(await f.quota.resumeCircleUploads(f.id), true);

    deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent = assertVectors;
    deletion.dependencies.deleteCircleDocument = async () => { throw new Error("Unknown Mongo deletion outcome"); };
    await assert.rejects(deletion.run(), /Unknown Mongo deletion outcome/);
    assert.equal(await f.quota.resumeCircleUploads(f.id), false);
    assert.ok(await f.circleRecords.findOne({ _id: f.circle._id }));
});

integration("legacy deletion claims remain closed because earlier destructive work was not recorded", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    await f.quota.initialize(f.id);
    await f.quotas.updateOne({ _id: f.id }, { $set: { circleDeletion: { token: "legacy", retryAfter: new Date(0) } } });
    assert.equal(await f.quota.resumeCircleUploads(f.id), false);
    deletion.dependencies.vectorCleanup!.assertCircleVectorsAbsent = async () => { throw new Error("Vector check failed"); };
    await assert.rejects(deletion.run(), /Vector check failed/);
    assert.equal(await f.quota.resumeCircleUploads(f.id), false);
});

integration("category and upload admission refuse a missing ledger with existing Repository artifacts", async () => {
    for (const artifact of ["document", "media"] as const) {
        const f = fixture();
        const existing = await f.uploads.upload(moderator, f.id, sample(), request());
        if (artifact === "document") await f.media.deleteMany({ circleId: f.id });
        else await f.documents.deleteOne({ _id: new ObjectId(existing.id) });
        await f.quotas.deleteOne({ _id: f.id });

        const admission = await Promise.allSettled([
            f.catalog.createCategory(moderator, f.id, "Requires reconciliation"),
            f.uploads.upload(moderator, f.id, sample(), request()),
        ]);
        for (const result of admission) {
            assert.equal(result.status, "rejected");
            if (result.status === "rejected") assert.match(String(result.reason), /storage requires reconciliation/i);
        }
        assert.equal(await f.quotas.findOne({ _id: f.id }), null);
        assert.equal(await f.categories.countDocuments({ circleId: f.id }), 0);
        assert.equal(f.hooks.puts, 1);
    }
});

integration("category admission reuses a ledger initialized concurrently by a successful upload", async () => {
    const f = fixture();
    await f.seeded;
    let observing!: () => void;
    let resume!: () => void;
    const observed = new Promise<void>((resolve) => { observing = resolve; });
    const continueLookup = new Promise<void>((resolve) => { resume = resolve; });
    const findOne = f.documents.findOne.bind(f.documents);
    let delayed = false;
    f.documents.findOne = (async (...args: Parameters<typeof f.documents.findOne>) => {
        const filter = args[0];
        if (!delayed && filter?.circleId === f.id && Object.keys(filter).length === 1) {
            delayed = true;
            observing();
            await continueLookup;
        }
        return findOne(...args);
    }) as typeof f.documents.findOne;

    const category = f.catalog.createCategory(moderator, f.id, "Concurrent category");
    await Promise.race([observed, category]);
    try {
        await f.uploads.upload(moderator, f.id, sample(), request());
        assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    } finally {
        resume();
    }
    assert.equal((await category).name, "Concurrent category");
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    assert.equal(await f.categories.countDocuments({ circleId: f.id }), 1);
});

const deletionRecoveryRunbook = readFileSync(new URL("../../../docs/REPOSITORY_RECOVERY.md", import.meta.url), "utf8");
const recoveryProcedure = deletionRecoveryRunbook.split("~~~javascript\n")[1]?.split("\n~~~")[0];
assert.ok(recoveryProcedure, "Exercise the exact operator procedure documented in the runbook");
const clearStoppedRepositoryDeletion: (
    database: { getCollection: (name: string) => unknown },
    id: ObjectId,
    claim: RepositoryQuota["circleDeletion"],
    confirmedDrain: boolean,
) => Promise<number> = runInNewContext("(" + recoveryProcedure + ")");

integration("the guarded operator procedure recovers a saturated claim and fences the old token", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const original = await deletion.dependencies.beginRepositoryDeletion(f.id);
    const workers = Array.from({ length: MAX_DELETION_WORKERS }, () => new ObjectId().toHexString());
    await f.quotas.updateOne({ _id: f.id }, { $set: {
        "circleDeletion.workers": workers, "circleDeletion.retryAfter": new Date(0),
    } });
    const inspected = (await f.quota.get(f.id))!.circleDeletion;
    const database = { getCollection: (name: string) => name === "circles" ? f.circleRecords : f.quotas };

    await assert.rejects(deletion.run(), /worker tracking is full/);
    assert.deepEqual((await f.quota.get(f.id))?.circleDeletion, inspected);
    assert.equal(await f.quota.resumeCircleUploads(f.id), false);
    await assert.rejects(clearStoppedRepositoryDeletion(database, f.circle._id, inspected, false), /verified worker drain/);
    await assert.rejects(clearStoppedRepositoryDeletion(database, new ObjectId(), inspected, true), /canonical Circle is missing/);

    assert.equal(await clearStoppedRepositoryDeletion(database, f.circle._id, inspected, true), 1);
    assert.equal(await original.enter(), false);
    await original.abandon();
    assert.equal((await f.quota.get(f.id))?.circleDeletion, undefined);
    await f.uploads.upload(moderator, f.id, sample(), request());
});

integration("the operator procedure can clear an untracked legacy claim after a verified drain", async () => {
    const f = fixture();
    await f.seeded;
    await f.quota.initialize(f.id);
    await f.quotas.updateOne({ _id: f.id }, { $set: { circleDeletion: { token: "legacy-untracked", retryAfter: new Date(0) } } });
    const inspected = (await f.quota.get(f.id))!.circleDeletion;
    const database = { getCollection: (name: string) => name === "circles" ? f.circleRecords : f.quotas };
    assert.equal(await f.quota.resumeCircleUploads(f.id), false);
    assert.equal(await clearStoppedRepositoryDeletion(database, f.circle._id, inspected, true), 1);
    assert.equal((await f.quota.get(f.id))?.circleDeletion, undefined);
});

integration("operator recovery refuses a replaced token or a changed ledger", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    await deletion.dependencies.beginRepositoryDeletion(f.id);
    const inspected = (await f.quota.get(f.id))!.circleDeletion;
    const database = { getCollection: (name: string) => name === "circles" ? f.circleRecords : f.quotas };
    await f.quotas.updateOne({ _id: f.id }, { $set: { "circleDeletion.token": "a later token" } });
    const current = (await f.quota.get(f.id))!.circleDeletion;
    await assert.rejects(clearStoppedRepositoryDeletion(database, f.circle._id, inspected, true), /not cleared/);
    assert.deepEqual((await f.quota.get(f.id))?.circleDeletion, current);
    await f.quotas.updateOne({ _id: f.id }, { $set: { chargedBytes: 7 } });
    await assert.rejects(clearStoppedRepositoryDeletion(database, f.circle._id, current, true), /not cleared/);
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
});

integration("a lost recovery acknowledgment cannot clear a later deletion claim", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    await deletion.dependencies.beginRepositoryDeletion(f.id);
    const inspected = (await f.quota.get(f.id))!.circleDeletion;
    const update = f.quotas.updateOne.bind(f.quotas);
    const lostAcknowledgment = {
        getCollection: (name: string) => name === "circles" ? f.circleRecords : {
            updateOne: async (...args: Parameters<typeof update>) => {
                await update(...args);
                throw new Error("Recovery response lost");
            },
        },
    };
    await assert.rejects(clearStoppedRepositoryDeletion(lostAcknowledgment, f.circle._id, inspected, true), /response lost/);
    assert.equal((await f.quota.get(f.id))?.circleDeletion, undefined);

    await deletion.dependencies.beginRepositoryDeletion(f.id);
    const later = (await f.quota.get(f.id))!.circleDeletion;
    const database = { getCollection: (name: string) => name === "circles" ? f.circleRecords : f.quotas };
    await assert.rejects(clearStoppedRepositoryDeletion(database, f.circle._id, inspected, true), /not cleared/);
    assert.deepEqual((await f.quota.get(f.id))?.circleDeletion, later);
});

integration("Circle deletion blocks on categories while disabled and scoped cleanup keeps Repository files", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const category = await f.catalog.createCategory(moderator, f.id, "Field notes");
    const clean = () => clearRepositoryCategoriesForDeletion(f.id, f);
    f.circle.enabledModules = [];
    f.visibility.enabled = false;
    await assert.rejects(deletion.run(), /categories or storage obligations/);
    assert.deepEqual(deletion.calls, []);

    f.circle.enabledModules = ["repository"];
    f.visibility.enabled = true;
    const file = await f.uploads.upload(moderator, f.id, sample(), { ...request(), categoryId: category.id });
    const documentId = new ObjectId(file.id);
    f.circle.enabledModules = [];
    f.visibility.enabled = false;
    await assert.rejects(f.catalog.listCategories(admin, f.id, {}), /unavailable/);
    assert.equal(await clean(), false);
    assert.equal(await f.categories.countDocuments({ circleId: f.id }), 0);
    const preserved = await f.documents.findOne({ _id: documentId });
    assert.equal(preserved?.categoryId, undefined);
    assert.equal(preserved?.lifecycle.state, "active");
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    assert.equal(f.blobs.size, 1);
    assert.equal(f.visibility.enabled, false);
});

integration("an admitted category writer blocks deletion until cleanup fences its delayed insert", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const insert = f.categories.insertOne.bind(f.categories);
    let ready!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => { ready = resolve; });
    const continueInsert = new Promise<void>((resolve) => { resume = resolve; });
    f.categories.insertOne = async (...args) => {
        ready();
        await continueInsert;
        return insert(...args);
    };
    const creating = f.catalog.createCategory(moderator, f.id, "Unfinished");
    const denied = assert.rejects(creating, /cancelled/);
    await Promise.race([waiting, creating]);
    try {
        await assert.rejects(deletion.run(), /in progress/);
        assert.deepEqual(deletion.calls, []);
        f.circle.enabledModules = [];
        f.visibility.enabled = false;
        assert.equal(await clearRepositoryCategoriesForDeletion(f.id, f), false);
        await deletion.run();
    } finally {
        resume();
    }
    await denied;
    assert.equal(await f.categories.countDocuments({ circleId: f.id }), 0);
    assert.equal(await f.categories.countDocuments({ repositoryCategoryCancelled: true }), 1);
    assert.deepEqual((await f.quota.get(f.id))?.categoryCreations, []);
});

integration("deletion excludes a category writer that passed authorization before admission", async () => {
    const f = fixture();
    const deletion = await circleDeletionFixture(f);
    const begin = f.quota.beginCategoryCreation;
    let ready!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => { ready = resolve; });
    const continueClaim = new Promise<void>((resolve) => { resume = resolve; });
    f.quota.beginCategoryCreation = async (...args) => {
        ready();
        await continueClaim;
        return begin(...args);
    };
    const creating = f.catalog.createCategory(moderator, f.id, "Too late");
    const denied = assert.rejects(creating, /deletion is in progress/);
    await Promise.race([waiting, creating]);
    try {
        await deletion.run();
    } finally {
        resume();
    }
    await denied;
    assert.equal(await f.categories.countDocuments({ circleId: f.id }), 0);
});

integration("an expired publisher cannot recreate media or staging after a revoked upload is cleaned", async () => {
    const f = fixture();
    const key = request();
    const writeMedia = f.publication.writeMedia;
    let reached!: () => void;
    let proceed!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const resume = new Promise<void>((resolve) => { proceed = resolve; });
    f.publication.writeMedia = async (...args) => {
        reached();
        await resume;
        return writeMedia(...args);
    };
    const uploading = f.uploads.upload(moderator, f.id, sample(), key);
    const denied = assert.rejects(uploading, /unavailable/);
    await Promise.race([waiting, uploading]);
    const attempt = (await f.quota.get(f.id))!.uploads[0];
    const slot = () => f.media.findOne<RepositoryMediaRow>({ _id: attempt.media._id });
    try {
        await expirePublication(f);
        await f.publication.recoverCircle(f.id);
        assert.equal((await slot())?.repositoryMediaClaim?.token, undefined);
        f.circle.accessRules = { repository: { upload: [] } };
        assert.deepEqual(await f.uploads.reconcile(admin, f.id), { expired: 0, recovered: 1, remaining: 0 });
        assert.equal((await f.quota.get(f.id))?.chargedBytes, 0);
        assert.equal(f.blobs.size, 0);
        assert.deepEqual(await slot(), { _id: attempt.media._id, repositoryMediaRetired: true });
    } finally {
        proceed();
    }
    await denied;
    assert.equal(await f.publication.acquire(attempt), null);
    assert.equal(await f.publication.getStage(attempt), null);
    assert.equal(await f.documents.countDocuments({ "lifecycle.state": "active" }), 0);
    assert.equal((await f.download(admin, attempt.document.mediaId)).status, 404);
    assert.deepEqual(await slot(), { _id: attempt.media._id, repositoryMediaRetired: true });
    // Reauthorizing does not revive the rejected request. A new request can still publish normally.
    f.circle.accessRules = undefined;
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), key), /upload was rejected/);
    await f.uploads.upload(moderator, f.id, sample(), request());
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 1);
});

integration("Mongo serializes concurrent Access Rules saves and fences group deletion and recreation", async () => {
    const f = fixture();
    await f.seeded;
    const group = { handle: "editors", name: "Editors", title: "Editor", description: "", accessLevel: 400 };
    await f.circleRecords.updateOne({ _id: f.circle._id }, { $set: {
        userGroups: [group], "accessRules.repository": { view: ["members", "editors"], upload: ["editors"] },
    } });
    await f.memberRecords.updateOne({ circleId: f.id, userDid: member }, { $set: { userGroups: ["editors"] } });
    const snapshot = (await f.circleRecords.findOne({ _id: f.circle._id }))!;
    const concurrent = await Promise.all([
        saveCircleAccessSettings(snapshot, admin, { "accessRules.repository.upload": [] }, f.circleRecords),
        saveCircleAccessSettings(snapshot, admin, { "accessRules.repository.view": ["editors"] }, f.circleRecords),
    ]);
    assert.equal(concurrent.filter(Boolean).length, 1);

    const beforeDelete = (await f.circleRecords.findOne({ _id: f.circle._id }))!;
    const deletion = await getUserGroupSettingsChanges(beforeDelete, [], f.memberRecords);
    assert.ok(await saveCircleAccessSettings(beforeDelete, admin, deletion, f.circleRecords));
    assert.equal(await saveCircleAccessSettings(beforeDelete, admin, { "accessRules.repository.upload": ["editors"] }, f.circleRecords), null);
    const deleted = (await f.circleRecords.findOne({ _id: f.circle._id }))!;
    assert.equal(deleted.accessRules?.repository.view.includes("editors"), false);
    assert.equal(deleted.accessRules?.repository.upload.includes("editors"), false);
    assert.deepEqual(deleted.retiredUserGroupHandles, ["editors"]);

    await assert.rejects(getUserGroupSettingsChanges(deleted, [group], f.memberRecords), /different handle/);
    const replacement = { ...group, handle: "new-editors" };
    assert.ok(await saveCircleAccessSettings(
        deleted, admin, await getUserGroupSettingsChanges(deleted, [replacement], f.memberRecords), f.circleRecords,
    ));
    const grants = (await f.circleRecords.findOne({ _id: f.circle._id }))!;
    assert.equal(grants.accessRules?.repository.view.includes(replacement.handle), false);
    assert.deepEqual((await f.memberRecords.findOne({ circleId: f.id, userDid: member }))?.userGroups, ["editors"]);
    assert.equal(await canAccessRepository(member, f.id, { action: "upload" }, {
        findCircle: async () => grants,
        findMember: (userDid, circleId) => f.memberRecords.findOne({ userDid, circleId }),
    }), false);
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
    const uncategorised = await f.uploads.upload(admin, f.id, sample(), { ...request(), title: "Pending reference" });
    await f.catalog.recycle(admin, f.id, uncategorised.id);
    assert.deepEqual((await f.catalog.listCategories(member, f.id, {})).counts,
        { all: 1, uncategorised: 0, byCategory: { [category.id]: 1 } });
    await f.catalog.restore(admin, f.id, uncategorised.id);
    assert.deepEqual((await f.catalog.listCategories(member, f.id, { limit: 1 })).counts,
        { all: 2, uncategorised: 1, byCategory: { [category.id]: 1 } });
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

integration("Undo only restores the recycle operation that issued it", async () => {
    const f = fixture();
    const { id } = await f.uploads.upload(admin, f.id, sample(), request());
    const first = await f.catalog.recycle(admin, f.id, id);
    await assert.rejects(f.catalog.restore(moderator, f.id, id, first.recycleId), /unavailable/);
    await f.catalog.restore(admin, f.id, id, first.recycleId);
    const second = await f.catalog.recycle(admin, f.id, id);
    await assert.rejects(f.catalog.restore(admin, f.id, id, first.recycleId), /unavailable/);
    await f.catalog.restore(admin, f.id, id, second.recycleId);
    assert.equal((await f.catalog.get(admin, f.id, id)).id, id);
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
    assert.deepEqual(await f.catalog.list(member, f.id, { categoryId: null }), { documents: [], hasMore: false });
    assert.equal((await f.catalog.list(member, f.id, { categoryId: category.id })).documents[0].id, doc.id);
    await f.catalog.deleteCategory(moderator, f.id, category.id);
    await f.catalog.deleteCategory(moderator, f.id, category.id);
    assert.equal(await f.documents.countDocuments({ circleId: f.id }), 1);
    const row = await f.catalog.get(member, f.id, doc.id);
    assert.equal(row.title, "Updated");
    assert.equal(row.categoryId, null);
    assert.equal((await f.catalog.list(member, f.id, { categoryId: null })).documents[0].id, doc.id);
    await f.documents.updateOne({ _id: new ObjectId(doc.id) }, { $set: { categoryId: foreign.id } });
    const uncategorised = await f.catalog.list(member, f.id, { categoryId: null });
    assert.equal(uncategorised.documents[0].id, doc.id);
    assert.equal(uncategorised.documents[0].categoryId, null);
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

test("object cleanup requires a matching unversioned object and confirmed absence", async () => {
    const record = { bucket: "synthetic", objectKey: "fixture", size: 7 };
    let removals = 0;
    let present = true;
    let removeSucceeds = false;
    let versioned = true;
    let size = 7;
    const checksum = "e".repeat(64);
    const client: Parameters<typeof confirmRepositoryObjectRemoval>[1] = {
        getBucketVersioning: async () => versioned ? { Status: "Suspended" } : {},
        statObject: async () => {
            if (!present) throw Object.assign(new Error("Missing fixture"), { code: "NoSuchKey" });
            return { size, lastModified: new Date(), etag: "synthetic", metaData: { "repository-sha256": checksum } };
        },
        removeObject: async () => {
            removals++;
            if (removeSucceeds) present = false;
        },
    };
    await assert.rejects(confirmRepositoryObjectRemoval(record, client), /all object versions/);
    versioned = false;
    size = 8;
    await assert.rejects(confirmRepositoryObjectRemoval(record, client), /size changed/);
    assert.equal(removals, 0);
    size = 7;
    await assert.rejects(confirmRepositoryObjectRemoval(record, client, "f".repeat(64)), /checksum changed/);
    assert.equal(removals, 0);
    await assert.rejects(confirmRepositoryObjectRemoval(record, client, checksum), /unconfirmed/);
    removeSucceeds = true;
    await confirmRepositoryObjectRemoval(record, client);
    await confirmRepositoryObjectRemoval(record, client);
    assert.equal(removals, 2, "a retry of confirmed absence must be harmless");
});

integration("scheduled purge observes the retention deadline and works independently of user-facing circle status", async () => {
    for (const moderationStatus of ["active", "paused", "suspended", "removed"] as const) {
        const f = fixture();
        const { id } = await f.uploads.upload(admin, f.id, sample(), request());
        await f.catalog.recycle(admin, f.id, id);
        f.circle.moderationStatus = moderationStatus;
        f.circle.enabledModules = [];
        f.visibility.enabled = false;
        f.roles.clear();
        f.time.value = new Date(f.time.value.getTime() + REPOSITORY_RETENTION_MS - 1);
        assert.deepEqual(await f.purge.runBatch(), { examined: 0, deleted: 0, pending: 0 });
        assert.equal(f.blobs.size, 1);
        f.time.value = new Date(f.time.value.getTime() + 1);
        assert.deepEqual(await f.purge.runBatch(), { examined: 1, deleted: 1, pending: 0 });
        assert.equal(f.blobs.size, 0);
        assert.equal(await f.media.countDocuments({ storageClass: "private" }), 0);
        assert.equal((await f.quota.get(f.id))?.chargedBytes, 0);
    }
});

integration("canonical administrators alone can purge and a durable claim defeats restore and concurrent retries", async () => {
    const f = fixture();
    f.circle.visibility = "secret";
    const originalRequest = request();
    const { id } = await f.uploads.upload(admin, f.id, sample(), originalRequest);
    const source = (await f.documents.findOne({ _id: new ObjectId(id) }))!;
    await assert.rejects(f.purge.permanentlyDelete(admin, f.id, id), /unavailable/);
    await f.catalog.recycle(admin, f.id, id);
    for (const did of [moderator, member, outsider]) {
        await assert.rejects(f.purge.permanentlyDelete(did, f.id, id), /unavailable/);
    }
    await assert.rejects(f.purge.permanentlyDelete(admin, f.foreignId, id), /unavailable/);
    assert.equal((await f.download(member, source.mediaId)).status, 404);
    let signalStarted!: () => void;
    let signalConcurrent!: () => void;
    let unblock!: () => void;
    let discards = 0;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const concurrent = new Promise<void>((resolve) => { signalConcurrent = resolve; });
    const unblocked = new Promise<void>((resolve) => { unblock = resolve; });
    f.hooks.discard = async () => {
        (++discards === 1 ? signalStarted : signalConcurrent)();
        await unblocked;
    };
    const first = f.purge.permanentlyDelete(admin, f.id, id);
    await Promise.race([started, first.then(() => assert.fail("Purge did not reach the object step."))]);
    let second: Promise<unknown> | undefined;
    try {
        assert.equal((await f.catalog.listRecycled(admin, f.id, {})).documents[0].cleanupPending, true);
        assert.equal((await f.download(member, source.mediaId)).status, 404);
        await assert.rejects(f.catalog.restore(admin, f.id, id), /unavailable/);
        second = f.purge.runBatch();
        await Promise.race([concurrent, second.then(() => assert.fail("Second worker did not reach object cleanup."))]);
    } finally {
        unblock();
        await Promise.all([first, second]);
    }
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "deleted" });
    await assert.rejects(f.uploads.upload(admin, f.id, sample(), originalRequest), /already in use/);
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 0);
    const tombstone = (await f.documents.findOne({ _id: source._id }))!;
    assert.deepEqual(Object.keys(tombstone).sort(), ["_id", "circleId", "lifecycle"]);
    assert.equal((await f.download(member, source.mediaId)).status, 404);
});

integration("a late scheduled retry cannot modify a tombstone finalized by a manual purge", async () => {
    const f = fixture();
    const original = request();
    const { id } = await f.uploads.upload(admin, f.id, sample(), original);
    const otherFile = sample("keep this document");
    const survivor = await f.uploads.upload(admin, f.id, otherFile, request());
    const filter = { _id: new ObjectId(id) };
    const { mediaId } = (await f.documents.findOne(filter))!;
    await f.catalog.recycle(admin, f.id, id);
    f.time.value = new Date(f.time.value.getTime() + REPOSITORY_RETENTION_MS);

    // Hold the scheduled worker inside discard until the administrator finishes the same claim.
    // Its stale objectRemovedAt update will then miss and take the retry path.
    let manualStatus: string | undefined;
    let finalized: unknown;
    f.hooks.discard = async () => {
        f.hooks.discard = async () => {};
        manualStatus = (await f.purge.permanentlyDelete(admin, f.id, id)).status;
        finalized = await f.documents.findOne(filter);
    };

    const batch = await f.purge.runBatch();
    assert.equal(batch.examined, 1);
    assert.equal(manualStatus, "deleted");
    const tombstone = (await f.documents.findOne(filter))!;
    assert.deepEqual(Object.keys(tombstone).sort(), ["_id", "circleId", "lifecycle"]);
    assert.deepEqual(tombstone, finalized);
    assert.equal(tombstone.lifecycle.state, "purged");
    assert.deepEqual(await f.purge.runBatch(), { examined: 0, deleted: 0, pending: 0 });
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "deleted" });
    await assert.rejects(f.catalog.restore(admin, f.id, id), /unavailable/);
    await assert.rejects(f.uploads.upload(admin, f.id, sample(), original), /already in use/);
    assert.equal((await f.download(member, mediaId)).status, 404);
    assert.equal((await f.quota.get(f.id))?.chargedBytes, otherFile.size);
    assert.equal(f.blobs.size, 1);
    const remaining = (await f.documents.findOne({ _id: new ObjectId(survivor.id) }))!;
    assert.equal(await (await f.download(member, remaining.mediaId)).text(), "keep this document");
});

integration("unfinished purge operations retain their retry delay through quota settlement", async () => {
    const f = fixture();
    const { id } = await f.uploads.upload(admin, f.id, sample(), request());
    await f.catalog.recycle(admin, f.id, id);
    f.time.value = new Date(f.time.value.getTime() + REPOSITORY_RETENTION_MS);

    const expectDelayedRetry = async () => {
        assert.deepEqual(await f.purge.runBatch(), { examined: 1, deleted: 0, pending: 1 });
        f.time.value = new Date(f.time.value.getTime() + 10 * 60_000 - 1);
        assert.deepEqual(await f.purge.runBatch(), { examined: 0, deleted: 0, pending: 0 });
        f.time.value = new Date(f.time.value.getTime() + 1);
    };

    // A failed lookup leaves the expired document recycled, without a claim.
    const findCircle = f.visibility.findCircle;
    f.visibility.findCircle = async () => null;
    await expectDelayedRetry();
    f.visibility.findCircle = findCircle;

    // A failed deletion leaves a durable claim and the original object.
    f.hooks.discard = async () => {
        throw new Error("Synthetic object-store failure");
    };
    await expectDelayedRetry();
    assert.equal(f.blobs.size, 1);
    f.hooks.discard = async () => {};

    // Once the object is gone, a purged record still needs retries until accounting finishes.
    const release = f.quota.releasePurged;
    f.quota.releasePurged = async () => false;
    await expectDelayedRetry();
    assert.equal(f.blobs.size, 0);
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    f.quota.releasePurged = release;

    assert.deepEqual(await f.purge.runBatch(), { examined: 1, deleted: 1, pending: 0 });
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 0);
    const tombstone = (await f.documents.findOne({ _id: new ObjectId(id) }))!;
    assert.deepEqual(Object.keys(tombstone).sort(), ["_id", "circleId", "lifecycle"]);
});

integration("purging rejects foreign object paths, shared object aliases and missing canonical circles", async () => {
    const f = fixture();
    const { id } = await f.uploads.upload(admin, f.id, sample(), request());
    const foreign = await f.uploads.upload(admin, f.foreignId, sample(), request());
    await f.catalog.recycle(admin, f.id, id);
    const documents = await f.documents.find({}).toArray();
    const source = documents.find((doc) => doc._id.toHexString() === id)!;
    const other = documents.find((doc) => doc._id.toHexString() === foreign.id)!;
    const linked = (await f.media.findOne({ _id: new ObjectId(source.mediaId) }))!;
    const foreignMedia = (await f.media.findOne({ _id: new ObjectId(other.mediaId) }))!;
    await f.media.updateOne({ _id: linked._id }, { $set: { objectKey: foreignMedia.objectKey } });
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "pending" });
    await f.media.updateOne({ _id: linked._id }, { $set: { objectKey: linked.objectKey } });
    const alias = await f.media.insertOne({ ...linked, _id: new ObjectId() });
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "pending" });
    await f.media.deleteOne({ _id: alias.insertedId });
    const missingCircle = createRepositoryPurge({ ...f, findCircle: async () => null });
    assert.deepEqual(await missingCircle.runBatch(), { examined: 1, deleted: 0, pending: 1 });
    await f.quotas.updateOne({ _id: f.id }, { $set: { chargedBytes: 0 } });
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "pending" });
    assert.equal(f.blobs.size, 2);
    await f.quotas.updateOne({ _id: f.id }, { $set: { chargedBytes: 7 } });
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "deleted" });
    assert.ok(f.blobs.has(foreignMedia.objectKey));
    assert.equal((await f.quota.get(f.foreignId))?.chargedBytes, 7);
});

integration("purge recovers object failures and database interruptions without releasing another document's quota", async () => {
    const f = fixture();
    const { id } = await f.uploads.upload(admin, f.id, sample(), request());
    const surviving = await f.uploads.upload(admin, f.id, sample(), request());
    await f.catalog.recycle(admin, f.id, id);
    f.hooks.discard = async () => { throw new Error("Synthetic object-store failure"); };
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "pending" });
    assert.equal(f.blobs.size, 2);
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 14);
    f.hooks.discard = async () => {};
    const replace = f.documents.replaceOne.bind(f.documents);
    f.documents.replaceOne = async () => { throw new Error("Interrupted after media cleanup"); };
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "pending" });
    assert.equal(f.blobs.size, 1);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 1);
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 14);
    f.documents.replaceOne = replace;
    const update = f.documents.updateOne.bind(f.documents);
    f.documents.updateOne = async (...args) => {
        if ("$unset" in args[1] && args[1].$unset?.quotaPendingBytes === "") {
            throw new Error("Interrupted after atomic quota release");
        }
        return update(...args);
    };
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "pending" });
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    assert.equal((await f.catalog.listRecycled(admin, f.id, {})).pendingAccounting, true);
    f.documents.updateOne = update;
    assert.deepEqual(await f.purge.runBatch(), { examined: 1, deleted: 1, pending: 0 });
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "deleted" });
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
    assert.equal((await f.catalog.get(member, f.id, surviving.id)).size, 7);
    await f.catalog.recycle(admin, f.id, surviving.id);
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, surviving.id), { status: "deleted" });
    assert.deepEqual(await f.purge.permanentlyDelete(admin, f.id, id), { status: "deleted" });
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 0);
});

integration("scheduled upload recovery publishes only a positively matched object and leaves other writes charged", async () => {
    const f = fixture();
    f.hooks.afterPut = async () => { throw new Error("Acknowledgement lost"); };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /same request ID/);
    f.hooks.beforePut = async () => { throw new Error("Outcome unavailable"); };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /same request ID/);
    assert.equal((await f.uploads.runReconciliationBatch(f.findCircle)).circles, 0);
    f.time.value = new Date(f.time.value.getTime() + REPOSITORY_HOLD_MS + 1);
    assert.deepEqual(await f.uploads.runReconciliationBatch(f.findCircle), {
        circles: 1, expired: 0, recovered: 1, pending: 1, errors: 0,
    });
    assert.equal(await f.documents.countDocuments(), 1);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 1);
    assert.equal((await f.uploads.usage(admin, f.id)).reservedBytes, 7);
    assert.equal(f.hooks.puts, 2);
});

integration("reconciliation repairs a missing media link only with current uploader permission", async () => {
    const f = fixture();
    f.hooks.afterPut = async () => { throw new Error("Acknowledgement lost"); };
    await assert.rejects(f.uploads.upload(moderator, f.id, sample(), request()), /same request ID/);
    const attempt = (await f.quota.get(f.id))!.uploads[0];
    await f.quota.transition(attempt, "writing", "publishing");
    await f.documents.insertOne(attempt.document);
    f.roles.delete(moderator);
    assert.equal((await f.uploads.reconcile(admin, f.id)).remaining, 1);
    assert.equal(await f.media.countDocuments({ storageClass: "private" }), 0);
    assert.equal((await f.download(member, attempt.document.mediaId)).status, 404);
    f.roles.set(moderator, "moderators");
    assert.deepEqual(await f.uploads.reconcile(admin, f.id), { expired: 0, recovered: 1, remaining: 0 });
    assert.equal((await f.download(member, attempt.document.mediaId)).status, 200);
    assert.equal((await f.quota.get(f.id))?.chargedBytes, 7);
});
