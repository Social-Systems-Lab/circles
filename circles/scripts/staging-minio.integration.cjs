// Run via test-staging-minio.py from a clean, pinned application checkout.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { MongoClient, ObjectId } = require("mongodb");
const { Client } = require("minio");
const env = process.env;
const mode = env.MODE;
env.CIRCLES_MONGODB_DATABASE = "circles_stage1a_" + env.DB_NAME;
env.MONGODB_URI = "mongodb://127.0.0.1:" + Number(env.DB_PORT) + "/" + env.CIRCLES_MONGODB_DATABASE;
let step = "connect";
function pass(label) {
    process.stdout.write(mode + " PASS " + label + "\n");
}
console.log = console.warn = console.error = () => {};
const mongo = new MongoClient("mongodb://127.0.0.1:" + Number(env.DB_PORT), {
    serverSelectionTimeoutMS: 60000, directConnection: true,
    ...(mode === "bootstrap" ? {} : {
        authSource: env.CIRCLES_MONGODB_DATABASE, auth: { username: env.DB_USER, password: env.DB_PASSWORD },
    }),
});
const db = mongo.db(env.CIRCLES_MONGODB_DATABASE);
const pub = "circles", priv = "circles-private", ver = "circles-verification";
const unrelated = "unrelated-fixture";
const publicPolicy = bucket => JSON.stringify({ Version: "2012-10-17", Statement: [
    { Effect: "Allow", Principal: { AWS: ["*"] }, Action: ["s3:GetObject"], Resource: ["arn:aws:s3:::" + bucket + "/*"] },
] });
async function main() {
    if (mode === "bootstrap") {
        await db.command({ createUser: env.DB_USER, pwd: env.DB_PASSWORD, roles: [{ role: "dbOwner", db: env.CIRCLES_MONGODB_DATABASE }] });
        return pass("created disposable database identity");
    }
    if (mode === "authenticate") {
        const info = await db.command({ buildInfo: 1 });
        pass("MongoDB " + info.version);
        assert.equal(info.version, "7.0.43");
        assert.equal((await db.command({ connectionStatus: 1 })).authInfo.authenticatedUsers[0].user, env.DB_USER);
        return;
    }
    const s3 = new Client({ endPoint: "127.0.0.1", port: Number(env.MINIO_PORT), useSSL: false,
        accessKey: env.MINIO_ROOT_USERNAME, secretKey: env.MINIO_ROOT_PASSWORD, region: "us-east-1", transportAgent: new (require("node:http").Agent)({ keepAlive: false }) });
    const bytes = Buffer.from("fixture");
    if (mode === "provision") {
        for (const name of [pub, priv, ver]) {
            assert.ok(await s3.bucketExists(name));
            await assert.rejects(s3.getBucketPolicy(name), { code: "NoSuchBucketPolicy" });
        }
        for (const name of [unrelated, "empty-fixture"]) await s3.makeBucket(name);
        await s3.putObject(ver, "existing", bytes);
        await s3.putObject(unrelated, "existing", bytes);
        await s3.putObject(priv, "outside/existing", bytes);
        return pass("provisioning created three distinct buckets without anonymous policies");
    }
    const read = async stream => {
        const chunks = [];
        for await (const chunk of await stream) chunks.push(chunk);
        return Buffer.concat(chunks);
    };
    const list = async (bucket) => {
        const result = [];
        for await (const item of s3.listObjectsV2(bucket, "", true)) result.push(item.name);
        return result;
    };
    if (mode === "legacy-public") {
        const policy = JSON.parse(publicPolicy(pub));
        policy.Statement[0].Resource = ["arn:aws:s3:::" + pub + "/" + env.OWNER + "/image.png"];
        const baseline = JSON.parse(await s3.getBucketPolicy(pub));
        assert.ok(baseline.Statement.length && baseline.Statement.every(rule => rule.Effect === "Deny"));
        const temporary = { ...baseline, Statement: [...baseline.Statement, ...policy.Statement] };
        const key = env.OWNER + "/image.png";
        await s3.setBucketPolicy(pub, JSON.stringify(temporary));
        try {
            const direct = await fetch("http://127.0.0.1:" + env.MINIO_PORT + "/" + pub + "/" + key);
            assert.equal(direct.status, 200);
            assert.deepEqual(Buffer.from(await direct.arrayBuffer()), await read(s3.getObject(pub, key)));
        } finally {
            await s3.setBucketPolicy(pub, JSON.stringify(baseline));
            assert.deepEqual(JSON.parse(await s3.getBucketPolicy(pub)), baseline);
        }
        return pass("legacy anonymous image grant can bypass application guards directly");
    }
    if (mode === "audit") {
        assert.equal((await list(ver)).length, 2);
        assert.deepEqual(await list(priv), ["circle/guard", "outside/existing"]);
        assert.deepEqual(await list(pub), []);
        assert.deepEqual(await list(unrelated), ["existing"]);
        assert.equal(await s3.bucketExists("empty-fixture"), true);
        for (const bucket of [priv, ver, pub]) await assert.rejects(s3.getBucketPolicy(bucket), { code: "NoSuchBucketPolicy" });
        return pass("independent bucket inventory, privacy and deletion audit");
    }
    if (mode === "unsafe" || mode === "protect") {
        // Only unused synthetic prefixes on the isolated server. Never delete policies.
        for (const bucket of [priv, ver]) {
            const policy = JSON.parse(publicPolicy(bucket));
            policy.Statement[0].Resource = ["arn:aws:s3:::" + bucket + "/unused/*"];
            if (mode === "protect") policy.Statement[0].Effect = "Deny";
            await s3.setBucketPolicy(bucket, JSON.stringify(policy));
        }
        return;
    }
    if (mode === "check-protection") {
        for (const bucket of [priv, ver]) {
            const policy = JSON.parse(await s3.getBucketPolicy(bucket));
            assert.equal(policy.Statement.length, 1);
            assert.equal(policy.Statement[0].Effect, "Deny");
            assert.equal([policy.Statement[0].Resource].flat()[0], "arn:aws:s3:::" + bucket + "/unused/*");
        }
        assert.equal((await list(ver)).length, 3);
        return pass("protective denies and verification inventory intact");
    }
    if (mode.startsWith("set-")) {
        await s3.setBucketVersioning(priv, { Status: mode.slice(4) });
        return;
    }
    step = "load application";
    const pm = require("./src/lib/data/private-media.ts");
    const storage = require("./src/lib/data/storage.ts");
    if (mode === "privacy-check") {
        await assert.rejects(pm.ensurePrivateMediaBucketExists(), /must not allow anonymous/);
        await assert.rejects(storage.getVerificationFile("verification-private://existing"), /deny-only/);
        await assert.rejects(storage.saveVerificationFile(new File([bytes], "test.txt"), "test", "test"), /deny-only/);
        return pass("unsafe policy blocks private media and verification reads and writes");
    }
    if (mode === "deny-roundtrip" || mode === "rollback") {
        await pm.ensurePrivateMediaBucketExists();
        const before = await s3.getBucketPolicy(ver);
        assert.equal(JSON.parse(before).Statement[0].Effect, "Deny");
        await assert.rejects(s3.setBucketPolicy(ver, ""), { code: "AccessDenied" });
        assert.deepEqual(await read((await storage.getVerificationFile("verification-private://existing")).stream), bytes);
        if (mode === "deny-roundtrip") {
            const result = await storage.saveVerificationFile(new File([bytes], "deny.txt"), "fixture", randomUUID());
            assert.deepEqual(await read((await storage.getVerificationFile(result.url)).stream), bytes);
            await db.collection("recovery").insertOne({ locator: result.url });
        } else {
            const saved = await db.collection("recovery").findOne({});
            assert.deepEqual(await read((await storage.getVerificationFile(saved.locator)).stream), bytes);
            assert.deepEqual(await read(s3.getObject(priv, "circle/guard")), bytes);
            await assert.rejects(s3.getBucketPolicy(pub), { code: "AccessDenied" });
        }
        assert.equal(await s3.getBucketPolicy(ver), before);
        return pass("restricted access with unchanged protective policy");
    }
    if (mode === "seed-identity" || mode === "verify-identity") {
        const fs = require("node:fs"), crypto = require("node:crypto");
        const auth = require("./src/lib/auth/auth.ts");
        const hash = data => crypto.createHash("sha256").update(data).digest("hex");
        const file = env.HOME + "/identity.json";
        if (mode === "seed-identity") {
            process.umask(0o077);
            const server = await auth.createServerDid();
            const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
            const pem = key => key.export({ type: "pkcs1", format: "pem" });
            const did = hash(pem(pair.publicKey)), dir = auth.USERS_DIR + "/" + did;
            fs.mkdirSync(dir, { recursive: true });
            const salt = crypto.randomBytes(16), iv = crypto.randomBytes(16);
            const key = crypto.pbkdf2Sync(env.FIXTURE_PASSWORD, salt, 100000, 32, "sha512");
            const cipher = crypto.createCipheriv(auth.ENCRYPTION_ALGORITHM, key, iv);
            fs.writeFileSync(dir + "/salt.bin", salt);
            fs.writeFileSync(dir + "/iv.bin", iv);
            fs.writeFileSync(dir + "/publicKey.pem", pem(pair.publicKey));
            fs.writeFileSync(dir + "/privateKey.pem.enc", cipher.update(pem(pair.privateKey), "utf8", "hex") + cipher.final("hex"));
            fs.writeFileSync(file, JSON.stringify({ did, server: server.did }));
        }
        const { did, server } = JSON.parse(fs.readFileSync(file));
        const challenge = crypto.randomBytes(32).toString("hex");
        assert.equal(hash(auth.getServerPublicKey()), server);
        assert.equal(hash(auth.getUserPublicKey(did)), did);
        assert.equal(auth.authenticateUser(did, env.FIXTURE_PASSWORD), true);
        assert.throws(() => auth.authenticateUser(did, "invalid-fixture"), auth.AuthenticationError);
        for (const [pubKey, signature] of [
            [auth.getServerPublicKey(), auth.signRegisterServerChallenge(challenge)],
            [auth.getUserPublicKey(did), auth.signRegisterUserChallenge(did, env.FIXTURE_PASSWORD, challenge)]
        ]) assert.ok(crypto.verify("sha256", Buffer.from(challenge), pubKey, Buffer.from(signature, "base64")));
        return pass("user password, DID, server identity and both fresh challenge signatures");
    }
    if (mode === "seed-sensitive") {
        const { createHash } = require("node:crypto");
        const { writeFileSync } = require("node:fs");
        const owner = env.OWNER;
        const { did, server } = JSON.parse(require("node:fs").readFileSync(env.HOME + "/identity.json"));
        const denied = new ObjectId();
        await db.collection("circles").insertOne({ _id: denied, circleType: "circle", moderationStatus: "suspended" });
        const legacy = owner + "/verification-attachment-test.png", suspended = denied + "/image.png";
        const active = owner + "/image.png";
        const mediaId = new ObjectId(), requestId = new ObjectId(), messageId = new ObjectId();
        const png = await require("sharp")({ create: { width: 103, height: 77, channels: 3, background: "orange" } }).png().toBuffer();
        const checksum = createHash("sha256").update(png).digest("hex");
        await s3.putObject(pub, suspended, png);
        await s3.putObject(pub, legacy, png);
        const activeHash = createHash("sha256").update(await read(s3.getObject(pub, active))).digest("hex");
        const key = "circle/" + owner + "/" + randomUUID() + ".png";
        await s3.putObject(priv, key, png, { "Content-Type": "image/png" });
        const attachment = await storage.saveVerificationFile(new File([png], "proof.png", { type: "image/png" }),
            String(requestId), String(messageId));
        await db.collection("circles").insertOne({ _id: new ObjectId(), circleType: "user", did, isAdmin: false });
        await db.collection("members").insertOne({ userDid: did, circleId: owner, userGroups: ["members"] });
        await db.collection("privateMedia").insertOne({ _id: mediaId, ownerType: "circle", circleId: owner, objectKey: key,
            storageClass: "private", bucket: priv, resourceType: "post", originalName: "private.png", size: png.length,
            contentType: "image/png", uploadedByDid: did, createdAt: new Date() });
        await db.collection("verifications").insertOne({ _id: requestId, userDid: did });
        await db.collection("verificationMessages").insertOne({ _id: messageId, requestId: String(requestId), attachments: [attachment] });
        await db.collection("recovery").createIndex({ locator: 1 }, { unique: true });
        writeFileSync(env.HOME + "/media.json", JSON.stringify({ did, server, checksum, activeHash, active, suspended, legacy, paths: [
            "/private-media/" + mediaId, "/verification-attachments/" + messageId + "/0",
        ] }), { mode: 0o600 });
        return pass("two authenticated PNG fixtures and indexed recovery reference");
    }
    if (mode === "snapshot" || mode === "compare") {
        const { createHash } = require("node:crypto");
        const { writeFileSync, readFileSync } = require("node:fs");
        const digest = value => createHash("sha256").update(value).digest("hex");
        const state = {};
        for (const name of (await db.listCollections().toArray()).map(c => c.name).sort()) {
            if (name.startsWith("system.")) continue;
            const col = db.collection(name);
            state["db/" + name] = [digest(JSON.stringify(await col.find().sort({ _id: 1 }).toArray())),
                digest(JSON.stringify((await col.indexes()).sort((a,b) => a.name.localeCompare(b.name))))];
        }
        for (const bucket of [pub, priv, ver]) {
            for (const key of await list(bucket)) state[bucket + "/" + key] = digest(await read(s3.getObject(bucket, key)));
            if (bucket !== pub) state[bucket] = digest(await s3.getBucketPolicy(bucket));
        }
        const { did } = JSON.parse(readFileSync(env.HOME + "/media.json"));
        assert.ok(await db.collection("circles").findOne({ did, circleType: "user" }));
        const file = env.HOME + "/snapshot.json";
        if (mode === "snapshot") writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
        else assert.deepEqual(state, JSON.parse(readFileSync(file)));
        return pass("database, indexes, DID, policies and content hashes " + Object.keys(state).length + " entries");
    }
    if (mode === "permit-list") {
        const baseline = JSON.parse(await s3.getBucketPolicy(pub));
        assert.ok(baseline.Statement.length === 1 && baseline.Statement[0].Effect === "Deny");
        const grant = JSON.parse(publicPolicy(pub)).Statement[0];
        grant.Action = ["s3:ListBucket"];
        grant.Resource = ["arn:aws:s3:::circles"];
        const temporary = { ...baseline, Statement: [...baseline.Statement, grant] };
        await s3.setBucketPolicy(pub, JSON.stringify(temporary));
        const listing = await fetch("http://127.0.0.1:" + env.MINIO_PORT + "/" + pub + "?list-type=2&max-keys=1");
        assert.equal(listing.status, 200);
        await listing.body.cancel();
        return pass("disposable anonymous listing grant active alongside Deny");
    }
    if (mode === "permit-probe" || mode === "remove-grant" || mode === "restore-grant" || mode === "remove-list") {
        // Disposable operator session only. Retain a real Deny while removing just the reviewed grant.
        const { readFileSync, writeFileSync } = require("node:fs");
        const rule = JSON.parse(publicPolicy(pub)).Statement[0];
        const deny = { ...rule, Effect: "Deny", Resource: ["arn:aws:s3:::circles/*/verification-attachment*"] };
        const file = env.HOME + "/grant-original.json";
        if (mode === "permit-probe") {
            await s3.setBucketPolicy(pub, JSON.stringify({ Version: "2012-10-17", Statement: [deny, rule] }));
            writeFileSync(file, await s3.getBucketPolicy(pub), { mode: 0o600 });
        } else {
            const original = JSON.parse(readFileSync(file));
            const reduced = { ...original, Statement: original.Statement.filter(s => s.Effect === "Deny") };
            assert.equal(reduced.Statement.length, 1);
            assert.equal(original.Statement.length, 2);
            assert.deepEqual(original.Statement.find(s => s.Effect === "Allow"), rule);
            const restoring = mode === "restore-grant";
            const expected = mode === "remove-list" ? { ...reduced, Statement: [...reduced.Statement,
                { ...rule, Action: ["s3:ListBucket"], Resource: ["arn:aws:s3:::circles"] }] } : restoring ? reduced : original;
            assert.deepEqual(JSON.parse(await s3.getBucketPolicy(pub)), expected);
            const next = restoring ? original : reduced;
            await s3.setBucketPolicy(pub, JSON.stringify(next));
            assert.deepEqual(JSON.parse(await s3.getBucketPolicy(pub)), next);
        }
        const direct = path => fetch("http://127.0.0.1:" + env.MINIO_PORT + "/" + pub + "/" + env.OWNER + "/" + path);
        assert.equal((await direct("verification-attachment-test.png")).status, 403);
        assert.equal((await direct("image.png")).status, mode.startsWith("remove-") ? 403 : 200);
        return pass("public grant transition preserved verification deny");
    }
    if (mode === "seed-web") {
        const sharp = require("sharp");
        const owner = new ObjectId(env.OWNER);
        await db.collection("circles").insertOne({ _id: owner, circleType: "circle", moderationStatus: "active" });
        for (const format of ["jpeg", "png", "gif", "webp"]) {
            const payload = await sharp({ create: { width: 128, height: 96, channels: 3, background: "blue" } })
                .toFormat(format).toBuffer();
            await s3.putObject(pub, owner + "/image." + format, payload);
        }
        await s3.putObject(pub, owner + "/verification-attachment-test.png", bytes);
        await s3.putObject(pub, owner + "/fake.png", Buffer.from("<script>bad</script>"), { "Content-Type": "image/png" });
        await s3.putObject(pub, owner + "/large.bin", Buffer.alloc(4 * 1024 * 1024, 73));
        return;
    }
    if (mode === "suspend") {
        const update = await db.collection("circles").updateOne({ _id: new ObjectId(env.OWNER) }, { $set: { moderationStatus: "suspended" } });
        assert.equal(update.modifiedCount, 1);
        return;
    }
    const guard = { bucket: priv, objectKey: "circle/guard", size: bytes.length };
    if (mode.startsWith("guard-")) {
        assert.equal((await s3.getBucketVersioning(priv)).Status, mode.slice(6));
        await assert.rejects(pm.confirmRepositoryObjectRemoval(guard, s3), /all object versions/);
        assert.deepEqual(await read(s3.getObject(priv, guard.objectKey)), bytes);
        return pass("versioning blocks removal");
    }
    const denied = error => ["AccessDenied", "Forbidden", "NotAuthorized"].includes(error.code);
    const missing = error => ["NotFound", "NoSuchKey"].includes(error.code);
    const anon = (bucket, key) => fetch("http://127.0.0.1:" + env.MINIO_PORT + "/" + bucket + "/" + key);
    step = "bucket probes";
    for (const bucket of [pub, priv, ver]) {
        assert.equal(await s3.bucketExists(bucket), true);
        assert.equal(await pm.privateMediaMinioClient.getBucketRegionAsync(bucket), "us-east-1");
    }
    await pm.ensurePrivateMediaBucketExists();
    assert.equal((await s3.getBucketVersioning(priv)).Status, undefined);
    pass(step);
    step = "denied operations";
    await assert.rejects(s3.makeBucket("forbidden-fixture"), denied);
    await assert.rejects(s3.removeBucket("empty-fixture"), denied);
    for (const bucket of [pub, priv, ver]) {
        await assert.rejects(list(bucket), denied);
        await assert.rejects(s3.setBucketPolicy(bucket, publicPolicy(bucket)), denied);
        await assert.rejects(s3.setBucketVersioning(bucket, { Status: "Enabled" }), denied);
        await assert.rejects(s3.setBucketPolicy(bucket, ""), denied);
        if (bucket === pub) await assert.rejects(s3.getBucketPolicy(bucket), denied);
        else await assert.rejects(s3.getBucketPolicy(bucket), { code: "NoSuchBucketPolicy" });
        if (bucket !== priv) await assert.rejects(s3.getBucketVersioning(bucket), denied);
    }
    for (const [bucket, key] of [[unrelated, "existing"], [priv, "outside/existing"]]) {
        await assert.rejects(s3.getObject(bucket, key), denied);
        await assert.rejects(s3.putObject(bucket, key, Buffer.alloc(0)), denied);
        await assert.rejects(s3.removeObject(bucket, key), denied);
    }
    await assert.rejects(s3.getObject(priv, "ungranted/missing"), denied);
    await assert.rejects(s3.removeObject(ver, "existing"), denied);
    const visible = await s3.listBuckets().catch(error => { if (denied(error)) return []; throw error; });
    assert.ok(visible.every(entry => [pub, priv, ver].includes(entry.name)));
    pass("no unrelated buckets visible, visible count " + visible.length);
    for (const bucket of [pub, priv, ver]) {
        const base = "http://127.0.0.1:" + env.MINIO_PORT + "/" + bucket;
        assert.equal((await fetch(base + "?list-type=2")).status, 403);
        assert.equal((await fetch(base + "/unauthorized", { method: "PUT", body: bytes })).status, 403);
    }
    pass("anonymous listing and writing denied on all buckets");
    pass("denied bucket changes, listing, foreign keys and verification deletion");
    step = "public image";
    const circle = { _id: new ObjectId(), enabledModules: ["repository"], circleType: "circle" };
    const id = circle._id.toHexString();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=", "base64");
    const file = new File([png], "image.png", { type: "image/png" });
    const image = await storage.saveFile(file, "image", id, true);
    const imageKey = image.url.slice("/storage/".length);
    assert.equal((await anon(pub, imageKey)).status, 403);
    assert.deepEqual(await read(s3.getObject(pub, imageKey)), png);
    await storage.deleteFile(image.url);
    await assert.rejects(s3.statObject(pub, imageKey), missing);
    const legacy = id + "/verification-attachment-fixture";
    await s3.putObject(pub, legacy, bytes);
    assert.deepEqual(await read((await storage.getVerificationFile("/storage/" + legacy)).stream), bytes);
    await s3.removeObject(pub, legacy);
    pass("public image upload, direct anonymous denial, delete and legacy verification read");
    step = "verification";
    assert.equal((await anon(ver, "existing")).status, 403);
    assert.deepEqual(await read((await storage.getVerificationFile("verification-private://existing")).stream), bytes);
    const save = () => storage.saveVerificationFile(file, id, randomUUID());
    const result = await save();
    assert.deepEqual(await read((await storage.getVerificationFile(result.url)).stream), png);
    assert.equal((await anon(ver, result.url.split("://")[1])).status, 403);
    pass("verification upload and read without policy mutation");
    step = "private media";
    const records = db.collection("attachments_" + mode);
    const deps = {
        ensureBucket: pm.ensurePrivateMediaBucketExists, putObject: s3.putObject.bind(s3),
        removeObject: s3.removeObject.bind(s3), insertRecord: record => records.insertOne(record),
    };
    for (const owner of [{ ownerType: "circle", circleId: id, resourceType: "post" },
                         { ownerType: "conversation", conversationId: randomUUID(), resourceType: "chat-message" }]) {
        const input = { ...owner, file, uploadedByDid: "did:fixture" };
        const saved = await pm.savePrivateFileWithDependencies(input, deps);
        const record = await records.findOne({ _id: new ObjectId(saved.mediaId) });
        assert.ok(pm.isValidPrivateMediaRecordStorage(record));
        assert.equal((await anon(priv, record.objectKey)).status, 403);
        assert.deepEqual(await read(s3.getObject(priv, record.objectKey)), png);
        await s3.removeObject(priv, record.objectKey);
        await assert.rejects(s3.statObject(priv, record.objectKey), missing);
        await assert.rejects(pm.savePrivateFileWithDependencies(input, { ...deps,
            insertRecord: async () => { throw Error("synthetic failure"); },
        }), /synthetic failure/);
    }
    pass("circle and conversation upload, private read, anonymous denial, deletion and rollback");
    step = "stat and exact removal";
    await s3.putObject(priv, guard.objectKey, bytes);
    await assert.rejects(pm.confirmRepositoryObjectRemoval({ ...guard, size: 99 }, s3), /size changed/);
    await assert.rejects(s3.statObject(priv, "circle/missing"), error => {
        if (!missing(error)) return false;
        pass("authorized missing HEAD returned " + error.code);
        return true;
    });
    await pm.confirmRepositoryObjectRemoval({ ...guard, objectKey: "circle/missing" }, s3);
    assert.deepEqual(await read(s3.getObject(priv, guard.objectKey)), bytes);
    pass("missing key distinct from denial and size mismatch preserved");
    step = "repository";
    const { createRepositoryQuotaStore, REPOSITORY_HOLD_MS, REPOSITORY_RETENTION_MS } = require("./src/lib/data/repository-quota.ts");
    const { createRepositoryCatalog } = require("./src/lib/data/repository-catalog.ts");
    const { createRepositoryUploads } = require("./src/lib/data/repository-upload.ts");
    const { createRepositoryPurge } = require("./src/lib/data/repository-purge.ts");
    const { canAccessRepository } = require("./src/lib/data/repository-access.ts");
    const documents = db.collection("documents_" + mode), media = db.collection("media_" + mode);
    const quota = createRepositoryQuotaStore(db.collection("quotas_" + mode));
    let clock = Date.now(), puts = 0, interrupted = false;
    const now = () => new Date(clock);
    const admin = "did:admin";
    const findCircle = async key => String(key) === id ? circle : null;
    const authorize = (did, key, op) => canAccessRepository(did, key, op, {
        isBackendEnabled: () => true, findCircle,
        findMember: async (userDid, circleId) => ({ userDid, circleId, userGroups: ["admins"] }),
    });
    const catalog = createRepositoryCatalog({ documents, categories: db.collection("categories_" + mode), media, authorize, now });
    const objects = { ...pm.repositoryPrivateObjects, async put(...args) {
        puts++;
        if (puts === 2) {
            // Abort an actual signed HTTP PUT after a partial body. No second write is allowed.
            const record = args[0];
            const url = await s3.presignedPutObject(priv, record.objectKey, 60);
            await new Promise((resolve, reject) => {
                const req = require("node:http").request(url, {
                    method: "PUT", headers: { "Content-Length": bytes.length }, agent: false,
                }, () => reject(Error("unexpected complete response")));
                req.on("error", error => { if (error.code !== "ECONNRESET") reject(error); });
                req.setTimeout(5000, () => req.destroy(Error("partial PUT timed out")));
                req.write(bytes.subarray(0, 2), () => setTimeout(() => {
                    req.destroy();
                    resolve();
                }, 100));
            });
            await assert.rejects(s3.statObject(priv, record.objectKey), missing);
            interrupted = true;
            throw Error("interrupted PUT");
        }
        await pm.repositoryPrivateObjects.put(...args);
        if (puts === 1) throw Error("lost acknowledgement");
    }};
    const dependencies = { catalog, quota, documents, media, now, objects, findCircle };
    const uploads = createRepositoryUploads(dependencies);
    const purge = createRepositoryPurge(dependencies);
    const text = data => new File([data], "doc.txt", { type: "text/plain" });
    const max = text(Buffer.alloc(25 * 1024 ** 2, 65));
    const retry = { requestId: randomUUID() };
    await assert.rejects(uploads.upload(admin, id, max, retry), /same request ID/);
    const pending = (await quota.get(id)).uploads[0];
    assert.equal((await s3.statObject(priv, pending.media.objectKey)).size, max.size);
    assert.equal((await anon(priv, pending.media.objectKey)).status, 403);
    await assert.rejects(uploads.upload(admin, id, text(bytes), { requestId: randomUUID() }), /same request ID/);
    assert.ok(interrupted);
    assert.equal((await uploads.usage(admin, id)).reservedBytes, max.size + bytes.length);
    clock += REPOSITORY_HOLD_MS + 1;
    assert.deepEqual(await uploads.runReconciliationBatch(findCircle), {
        circles: 1, expired: 0, recovered: 1, pending: 1, errors: 0,
    });
    const active = await uploads.upload(admin, id, max, retry);
    assert.equal(puts, 2);
    assert.equal(await documents.countDocuments(), 1);
    assert.equal(await media.countDocuments(), 1);
    assert.equal((await uploads.usage(admin, id)).reservedBytes, bytes.length);
    assert.equal((await uploads.usage(admin, id)).activeBytes, max.size);
    assert.deepEqual(await read(s3.getObject(priv, pending.media.objectKey)), Buffer.from(await max.arrayBuffer()));
    pass("25 MiB PUT, lost reply, reconciliation, idempotent retry, absent write stays charged");
    step = "repository purge";
    const neighbor = pending.media.objectKey + ".neighbor";
    await s3.putObject(priv, neighbor, bytes);
    await catalog.recycle(admin, id, active.id);
    clock += REPOSITORY_RETENTION_MS;
    assert.deepEqual(await purge.runBatch(), { examined: 1, deleted: 1, pending: 0 });
    assert.equal((await purge.runBatch()).examined, 0);
    assert.equal(await media.countDocuments(), 0);
    assert.equal((await quota.get(id)).chargedBytes, bytes.length);
    await assert.rejects(s3.statObject(priv, pending.media.objectKey), missing);
    assert.deepEqual(await read(s3.getObject(priv, guard.objectKey)), bytes);
    assert.deepEqual(await read(s3.getObject(priv, neighbor)), bytes);
    await s3.removeObject(priv, neighbor);
    pass("recycle, exact-object purge, no repeated settlement, adjacent key preserved");
}
main().catch(error => {
    const frame = error.stack?.split("\n").find(line => line.includes("[stdin]"));
    process.stdout.write(mode + " FAIL " + step + " " + error.name + " " + (error.cause?.code || error.actual?.code || "") + " " + (error.code || "") +
        " " + (frame?.match(/stdin\]:\d+/)?.[0] || "") + "\n");
    process.exitCode = 1;
}).finally(() => mongo.close());
