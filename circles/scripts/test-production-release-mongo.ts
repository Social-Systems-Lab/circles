import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";

const uri = process.env.OPS01_DISPOSABLE_MONGO_URI || "";
assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d{1,5}\/\?directConnection=true$/);
const database = `circles_ops01_test_${randomUUID().replaceAll("-", "")}`;
const deploymentId = "synthetic-onboarding";
const token = "synthetic-ops01-test-token";
const tokenVerifier = createHash("sha256").update(token).digest("hex");
const client = new MongoClient(uri, { timeoutMS: 5000 });
const db = client.db(database);
const routes = db.collection<{ _id: string; mode: string; deploymentId: string | null; updatedAt: Date; updatedBy: string }>(
    "registrationRouting",
);
const routeId = { _id: "registration-routing" };
const audit = db.collection("pendingRegistrationAuditEvents");
const owner = "ops01-00000000000000000000000000000001";
const other = "ops01-00000000000000000000000000000002";

async function ops(args: string[], suppliedToken = token) {
    const child = spawn(process.execPath, ["scripts/pending-registration-ops.ts", ...args], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
            NODE_ENV: "test",
            PATH: process.env.PATH,
            MONGODB_URI: uri,
            CIRCLES_MONGODB_DATABASE: database,
            REGISTRATION_DEPLOYMENT_ID: deploymentId,
            REGISTRATION_ROUTING_OPERATOR_TOKEN_SHA256: tokenVerifier,
        },
    });
    child.stdin.end(`${suppliedToken}\n`);
    const [code, output, errors] = await Promise.all([
        new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
        }),
        text(child.stdout), text(child.stderr),
    ]);
    assert(!output.includes(token) && !errors.includes(token));
    return { code, output };
}

async function route(action: string, actor: string, at: Date, previous = "", suppliedToken = token) {
    return ops([
        "routine-route", "--action", action, "--owner", actor, "--at", at.toISOString(), "--previous-actor", previous,
    ], suppliedToken);
}

async function currentRoute() {
    const current = await routes.findOne(routeId);
    assert(current);
    return current;
}

try {
    await client.connect();
    const firstAt = new Date("2026-11-28T00:00:00.000Z");
    await routes.insertOne({ ...routeId, mode: "pending", deploymentId, updatedAt: firstAt, updatedBy: "operator" });
    assert.notEqual((await route("pause", owner, firstAt, "operator", "invalid-token")).code, 0);
    assert.notEqual((await route("pause", owner, firstAt, "wrong-actor")).code, 0);
    const pauses = await Promise.all([
        route("pause", owner, firstAt, "operator"), route("pause", other, firstAt, "operator"),
    ]);
    assert.deepEqual(pauses.map(({ code }) => code).sort(), [0, 1]);
    const paused = await currentRoute();
    const winner = paused.updatedBy.replace(/:paused$/, "");
    const loser = winner === owner ? other : owner;
    assert.equal(paused.mode, "paused");
    assert.notEqual((await route("resume", loser, paused.updatedAt)).code, 0);
    assert.notEqual((await route("resume", winner, firstAt)).code, 0);
    await routes.updateOne(routeId, { $unset: { deploymentId: "" } });
    assert.notEqual((await route("resume", winner, paused.updatedAt)).code, 0, "missing state is ambiguous");
    await routes.updateOne(routeId, { $set: { deploymentId: null } });
    assert.equal((await route("resume", winner, paused.updatedAt)).code, 0);
    const resumed = await currentRoute();
    assert.equal(resumed.deploymentId, deploymentId);
    assert.notEqual((await route("contain", loser, resumed.updatedAt)).code, 0);
    assert.equal((await route("contain", winner, resumed.updatedAt)).code, 0);
    assert.equal((await currentRoute()).updatedBy, `${winner}:contained`);

    const retryAt = new Date();
    await routes.updateOne(routeId, { $set: { mode: "pending", deploymentId, updatedBy: "operator", updatedAt: retryAt } });
    assert.equal((await route("pause", owner, retryAt, "operator")).code, 0);
    const ownedPause = await currentRoute();
    assert.notEqual((await route("seal", other, ownedPause.updatedAt)).code, 0);
    assert.equal((await route("seal", owner, ownedPause.updatedAt)).code, 0);
    assert.notEqual((await route("resume", owner, ownedPause.updatedAt)).code, 0, "a late resume cannot reopen a sealed pause");

    await audit.createIndex({ pendingRegistrationId: 1, occurredAt: -1 });
    await audit.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await audit.insertOne({ pendingRegistrationId: "synthetic", occurredAt: new Date(), expiresAt: new Date("2099-01-01") });
    // A legacy reservation would be backfilled by the broad prepare-indexes
    // command. The dedicated audit-index operation must leave it untouched.
    await db.collection("pendingRegistrations").insertOne({ reservedDid: "synthetic-unclaimed-did" });
    await db.collection("pendingRegistrationDidReservations").insertOne({ did: "synthetic-preserved-did" });
    await db.collection("circles").insertOne({ did: "synthetic-existing-account" });
    const planned = await ops(["audit-index-plan"]);
    assert.equal(planned.code, 0);
    const plan = JSON.parse(planned.output);
    assert.equal(plan.documents, 1);
    assert.equal(plan.indexPresent, false);
    assert.equal((await audit.indexes()).length, 3);

    const prepare = ["prepare-audit-index", "--confirm", "PREPARE_PENDING_REGISTRATION_AUDIT_INDEX",
        "--max-documents", "1", "--max-storage-bytes", String(plan.storageBytes)];
    assert.notEqual((await ops(prepare)).code, 0, "five-minute drain is required");
    await routes.updateOne(routeId, { $set: { updatedAt: firstAt } });
    assert.notEqual((await ops(prepare, "bad-token")).code, 0);
    const undersized = [...prepare];
    undersized[4] = "0";
    assert.notEqual((await ops(undersized)).code, 0, "sizing ceiling is enforced");
    assert.equal((await audit.indexes()).length, 3);
    const readDocuments = async () => {
        const collections = (await db.listCollections().toArray()).map(({ name }) => name).sort();
        return Promise.all(collections.map(async (name) => [name, await db.collection(name).find().sort({ _id: 1 }).toArray()]));
    };
    const before = await readDocuments();
    for (const attempt of [1, 2]) {
        const prepared = await ops(prepare);
        assert.equal(prepared.code, 0, `approved attempt ${attempt}`);
        assert.equal(JSON.parse(prepared.output).indexPresent, true);
    }
    const indexes = await audit.indexes();
    assert.equal(indexes.length, 4);
    assert.equal(indexes.find(({ name }) => name === "occurredAt_-1")?.unique, undefined);
    assert.equal(indexes.find(({ name }) => name === "expiresAt_1")?.expireAfterSeconds, 0);
    assert.deepEqual(await readDocuments(), before, "audit-index creation must leave every document and collection unchanged");
    console.log("OPS01 atomic routing and scoped audit-index tests passed against disposable MongoDB.");
} finally {
    await db.dropDatabase();
    await client.close();
}
