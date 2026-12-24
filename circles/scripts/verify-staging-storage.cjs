// Executed by the release gate. Synthetic controls and session arrive only over stdin.
const fs = require("node:fs");
const crypto = require("node:crypto");
const { MongoClient, ObjectId } = require("mongodb");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Client } = require("minio");
// Mirror the reviewed bucket-privacy.ts contract in the standalone images.
// An unsupported Deny format can prevent verification uploads even when GET is private.
const { z } = require("zod");
const text = z.string().trim().min(1);
const values = z.union([text, z.array(text).min(1)]);
const deny = z.strictObject({
    Sid: z.string().optional(), Effect: z.literal("Deny"),
    Principal: z.union([text, z.strictObject({ AWS: values })]),
    Action: values, Resource: values,
    Condition: z.record(text, z.record(text, values)).optional(),
});
const denyOnly = z.strictObject({
    Version: z.literal("2012-10-17"), Id: z.string().optional(),
    Statement: z.union([deny, z.array(deny).min(1)]),
});
const env = process.env;
const pub = "circles", priv = "circles-private", ver = "circles-verification";
const id = randomUUID();
const payload = Buffer.from("kamooni-storage-probe-" + id);
const timeout = setTimeout(() => { console.error("Storage acceptance timed out"); process.exit(1); }, 60000);
let phase = "configuration";
async function check() {
    for (const [field, value] of Object.entries({
        APP_DIR: "/circles", CIRCLES_LOCAL_AUTH_DIR: "false", IS_BUILD: "false",
        ONBOARDING_USERS_DIR: "/circles/users", NODE_ENV: "production", CIRCLES_HOST: "circles",
        MINIO_HOST: "minio", MINIO_PORT: "9000", MINIO_BUCKET: pub,
        MINIO_PRIVATE_BUCKET: priv, MINIO_VERIFICATION_BUCKET: ver,
        REPOSITORY_BACKEND_ENABLED: "false", REPOSITORY_MAINTENANCE_ENABLED: "false",
    })) assert.equal(env[field], value);
    assert.ok(env.MINIO_ROOT_USERNAME && env.MINIO_ROOT_PASSWORD && !env.MINIO_ROOT_USER);
    const controls = JSON.parse(fs.readFileSync(0, "utf8"));
    const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
    phase = "persistent identity";
    assert.match(controls.did, /^[0-9a-f]{64}$/);
    for (const dir of ["/circles", "/circles/server", "/circles/users", "/circles/users/" + controls.did]) {
        assert.equal(fs.realpathSync(dir), dir);
        assert.ok(fs.statSync(dir).isDirectory());
    }
    const read = path => {
        assert.ok(fs.lstatSync(path).isFile() && fs.realpathSync(path) === path && fs.statSync(path).size > 0);
        return fs.readFileSync(path);
    };
    const user = "/circles/users/" + controls.did + "/";
    assert.equal(hash(read(user + "publicKey.pem")), controls.did);
    for (const name of ["salt.bin", "iv.bin", "privateKey.pem.enc"]) read(user + name);
    const server = read("/circles/server/publicKey.pem");
    assert.equal(hash(server), controls.server);
    const challenge = crypto.randomBytes(32);
    assert.ok(crypto.verify("sha256", challenge, server,
        crypto.sign("sha256", challenge, read("/circles/server/privateKey.pem"))));
    const client = new Client({ endPoint: "minio", port: 9000, useSSL: false,
        accessKey: env.MINIO_ROOT_USERNAME, secretKey: env.MINIO_ROOT_PASSWORD });
    for (const bucket of [pub, priv, ver]) {
        phase = bucket + " readiness";
        assert.ok(await client.bucketExists(bucket));
        if (bucket === pub) continue;
        try {
            const policy = JSON.parse(await client.getBucketPolicy(bucket));
            assert.ok(denyOnly.safeParse(policy).success);
        } catch (error) {
            if (!["NoSuchPolicy", "NoSuchBucketPolicy"].includes(error.code)) throw error;
        }
    }
    assert.ok(!(await client.getBucketVersioning(priv)).Status);
    const get = (url, headers = {}) => fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(5000) });
    const local = "http://127.0.0.1:3000";
    phase = "synthetic owner state";
    const mongo = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
    try {
        const circles = mongo.db(env.CIRCLES_MONGODB_DATABASE).collection("circles");
        for (const [label, status] of [["active", "active"], ["suspended", "suspended"]]) {
            const owner = controls[label].split("/")[0];
            assert.match(owner, /^[a-f0-9]{24}$/);
            assert.ok(await circles.findOne({ _id: new ObjectId(owner), circleType: "circle", moderationStatus: status }));
        }
        assert.ok(await circles.findOne({ did: controls.did, circleType: "user" }));
    } finally { await mongo.close(); }
    assert.equal(controls.legacy.split("/")[0], controls.active.split("/")[0]);
    assert.match(controls.legacy, /^[a-f0-9]{24}\/verification-attachment[\w.-]+$/);
    for (const label of ["active", "legacy", "suspended"]) {
        phase = "signed " + label;
        const key = controls[label];
        assert.match(key, /^[a-f0-9]{24}\/[a-zA-Z0-9_-][\w.-]+$/);
        if (label !== "legacy") assert.ok(!key.split("/")[1].startsWith("verification-attachment"));
        const stat = await client.statObject(pub, key);
        assert.ok(stat.size > 0 && stat.size <= 1048576);
        const bytes = [];
        for await (const part of await client.getObject(pub, key)) bytes.push(part);
        const expected = label === "active" ? controls.activeHash : controls.checksum;
        assert.equal(hash(Buffer.concat(bytes)), expected);
        phase = "circles anonymous direct access";
        const anonymous = await get("http://minio:9000/circles/" + key);
        assert.equal(anonymous.status, 403);
        await anonymous.body?.cancel();
        phase = "guarded " + label;
        for (const prefix of ["/storage/", "/uploads/"]) {
            const res = await get(local + prefix + key);
            assert.equal(res.status, label === "active" ? 200 : 404);
            assert.match(res.headers.get("cache-control") || "", /no-store/);
            if (label === "active") assert.equal(hash(Buffer.from(await res.arrayBuffer())), expected);
            else await res.body?.cancel();
        }
        assert.equal((await client.statObject(pub, key)).etag, stat.etag);
    }
    phase = "authenticated route";
    assert.equal(controls.paths.length, 2);
    assert.match(controls.paths[0], /^\/private-media\/[a-f0-9]{24}$/);
    assert.match(controls.paths[1], /^\/verification-attachments\/[a-f0-9]{24}\/0$/);
    for (const path of controls.paths) {
        const positive = await get(local + path, { Cookie: controls.cookie });
        assert.equal(positive.status, 200);
        assert.equal(hash(Buffer.from(await positive.arrayBuffer())), controls.checksum);
        assert.match(positive.headers.get("cache-control") || "", /no-store/);
        const anonymous = await get(local + path);
        assert.equal(anonymous.status, 404);
        await anonymous.body?.cancel();
    }
    for (const bucket of [pub, priv, ver]) {
        const key = (bucket === priv ? "circle/" : "") + "staging-storage-check/" + id + ".bin";
        phase = bucket + " anonymous listing";
        const listing = await get("http://minio:9000/" + bucket + "?list-type=2&max-keys=1");
        assert.equal(listing.status, 403);
        await listing.body?.cancel();
        phase = bucket + " write";
        await client.putObject(bucket, key, payload, payload.length);
        try {
            phase = bucket + " signed read";
            const stat = await client.statObject(bucket, key);
            assert.equal(stat.size, payload.length);
            const chunks = [];
            for await (const chunk of await client.getObject(bucket, key)) chunks.push(chunk);
            assert.deepEqual(Buffer.concat(chunks), payload);
            phase = bucket + " anonymous direct access";
            const direct = await get("http://minio:9000/" + bucket + "/" + key);
            assert.equal(direct.status, 403);
            await direct.body?.cancel();
            phase = bucket + " guarded access";
            for (const prefix of ["storage", "uploads"]) {
                const response = await get("http://127.0.0.1:3000/" + prefix + "/" + key);
                assert.equal(response.status, bucket === pub ? 200 : 404);
                if (bucket === pub) {
                    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
                    assert.match(response.headers.get("cache-control") || "", /no-store/);
                    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
                } else await response.body?.cancel();
            }
        } finally {
            // Verification objects have no runtime delete grant. Record their synthetic key for the operator.
            if (bucket === ver) console.log("Retained synthetic verification probe", key);
            else {
                await client.removeObject(bucket, key);
                await assert.rejects(client.statObject(bucket, key), e => ["NoSuchKey", "NotFound"].includes(e.code));
            }
        }
    }
}
check().then(() => console.log("Staging storage acceptance passed")).catch(() => {
    console.error("Storage acceptance failed during " + phase);
    process.exitCode = 1;
}).finally(() => clearTimeout(timeout));
