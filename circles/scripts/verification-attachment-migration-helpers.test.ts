import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "stream";
import {
    ensureLegacyVerificationDeny,
    ensureVerifiedPrivateCopy,
    hasEffectiveAnonymousGetObjectDeny,
} from "./verification-attachment-migration-helpers";

const publicBucket = "circles";
const privateBucket = "circles-verification";
const sourceObject = "owner/verification-attachment1.pdf";
const destinationObject = "request/message/legacy-0-verification-attachment1.pdf";

const fakeClient = (source: Buffer, destination?: Buffer) => {
    const objects = new Map<string, Buffer>([[`${publicBucket}/${sourceObject}`, source]]);
    if (destination) objects.set(`${privateBucket}/${destinationObject}`, destination);
    let copies = 0;
    const client = {
        async statObject(bucket: string, objectName: string) {
            const value = objects.get(`${bucket}/${objectName}`);
            if (!value) throw Object.assign(new Error("missing"), { code: "NoSuchKey" });
            return { size: value.length, etag: `etag-${value.length}` };
        },
        async getObject(bucket: string, objectName: string) {
            const value = objects.get(`${bucket}/${objectName}`);
            if (!value) throw Object.assign(new Error("missing"), { code: "NoSuchKey" });
            return Readable.from(value);
        },
        async copyObject(bucket: string, objectName: string) {
            copies++;
            objects.set(`${bucket}/${objectName}`, Buffer.from(source));
        },
    };
    return { client, copies: () => copies };
};

const ensure = (client: ReturnType<typeof fakeClient>["client"]) =>
    ensureVerifiedPrivateCopy({ client, publicBucket, privateBucket, sourceObject, destinationObject });

test("absent destination is copied and verified before an update is allowed", async () => {
    const fake = fakeClient(Buffer.from("evidence"));
    let mongoUpdates = 0;
    assert.equal(await ensure(fake.client), "copied");
    mongoUpdates++;
    assert.equal(fake.copies(), 1);
    assert.equal(mongoUpdates, 1);
});

test("matching destination is safely reused", async () => {
    const evidence = Buffer.from("evidence");
    const fake = fakeClient(evidence, Buffer.from(evidence));
    assert.equal(await ensure(fake.client), "reused");
    assert.equal(fake.copies(), 0);
});

test("different destination aborts before Mongo update", async () => {
    const fake = fakeClient(Buffer.from("evidence"), Buffer.from("altered!"));
    let mongoUpdates = 0;
    await assert.rejects(async () => {
        await ensure(fake.client);
        mongoUpdates++;
    }, /mismatch/);
    assert.equal(mongoUpdates, 0);
    assert.equal(fake.copies(), 0);
});

test("partial prior run is a safe retry", async () => {
    const evidence = Buffer.from("evidence");
    const fake = fakeClient(evidence);
    assert.equal(await ensure(fake.client), "copied");
    assert.equal(await ensure(fake.client), "reused");
    assert.equal(fake.copies(), 1);
});

const requiredResources = [
    "arn:aws:s3:::circles/*/verification-attachment*",
    "arn:aws:s3:::circles/archive/*/verification-attachment*",
];
const statement = {
    Effect: "Deny",
    Principal: "*",
    Action: ["s3:GetObject"],
    Resource: requiredResources,
};

test("complete anonymous GetObject deny is accepted", () => {
    assert.equal(hasEffectiveAnonymousGetObjectDeny({ Statement: [statement] }, requiredResources), true);
    assert.equal(
        hasEffectiveAnonymousGetObjectDeny(
            { Statement: [{ ...statement, Principal: { AWS: "*" } }] },
            requiredResources,
        ),
        true,
    );
});

test("wrong principal is rejected", () => {
    assert.equal(
        hasEffectiveAnonymousGetObjectDeny({ Statement: [{ ...statement, Principal: "user" }] }, requiredResources),
        false,
    );
});

test("wrong action is rejected", () => {
    assert.equal(
        hasEffectiveAnonymousGetObjectDeny(
            { Statement: [{ ...statement, Action: ["s3:PutObject"] }] },
            requiredResources,
        ),
        false,
    );
});

test("incomplete resources are rejected", () => {
    assert.equal(
        hasEffectiveAnonymousGetObjectDeny(
            { Statement: [{ ...statement, Resource: [requiredResources[0]] }] },
            requiredResources,
        ),
        false,
    );
});

for (const disallowedKey of ["Condition", "NotPrincipal", "NotAction", "NotResource"] as const) {
    test(`deny containing ${disallowedKey} is rejected`, () => {
        assert.equal(
            hasEffectiveAnonymousGetObjectDeny(
                { Statement: [{ ...statement, [disallowedKey]: { unexpected: true } }] },
                requiredResources,
            ),
            false,
        );
    });
}

test("malformed deny statements are rejected", () => {
    assert.equal(hasEffectiveAnonymousGetObjectDeny({ Statement: [null, "deny", 42] }, requiredResources), false);
});

test("deny attributes scattered across unrelated statements are rejected", () => {
    assert.equal(
        hasEffectiveAnonymousGetObjectDeny(
            {
                Statement: [
                    { Effect: "Deny", Principal: "user", Action: ["s3:GetObject"], Resource: requiredResources },
                    { Effect: "Allow", Principal: "*", Action: ["s3:GetObject"], Resource: requiredResources },
                ],
            },
            requiredResources,
        ),
        false,
    );
});

const grant = { ...statement, Effect: "Allow", Resource: ["arn:aws:s3:::circles/*"] };
const otherDeny = { ...statement, Action: ["s3:DeleteObject"] };
const policy = (Statement: unknown) => JSON.stringify({ Version: "2012-10-17", Id: "keep", Statement });
function policyClient(initial: string, readback?: string) {
    let stored = initial;
    let writes = 0;
    let reads = 0;
    return {
        async getBucketPolicy(bucket: string) {
            assert.equal(bucket, publicBucket);
            reads++;
            return writes ? (readback ?? stored) : stored;
        },
        async setBucketPolicy(bucket: string, raw: string) {
            assert.equal(bucket, publicBucket);
            stored = raw;
            writes++;
        },
        state: () => ({ stored, reads, writes }),
    };
}

for (const existing of [grant, [grant, otherDeny]]) {
    test(
        "migration retains public policy metadata and " +
            (Array.isArray(existing) ? "all statements" : "a singleton statement"),
        async () => {
            const client = policyClient(policy(existing));
            await ensureLegacyVerificationDeny(client, publicBucket);
            const installed = JSON.parse(client.state().stored);
            assert.equal(installed.Id, "keep");
            assert.deepEqual(installed.Statement.slice(0, -1), [existing].flat());
            assert.equal(client.state().reads, 2);
            await ensureLegacyVerificationDeny(client, publicBucket);
            assert.equal(client.state().writes, 1);
        },
    );
}

test("an existing singleton protective deny is left intact", async () => {
    const client = policyClient(policy(statement));
    await ensureLegacyVerificationDeny(client, publicBucket);
    assert.equal(client.state().writes, 0);
});

test("malformed or missing statements never cause a replacement policy", async () => {
    for (const initial of ["{", "{}", policy(null), policy([]), policy([grant, null]), policy({ Effect: "Deny" })]) {
        const client = policyClient(initial);
        await assert.rejects(ensureLegacyVerificationDeny(client, publicBucket));
        assert.equal(client.state().writes, 0);
    }
});

test("migration aborts on unreadable, incomplete, or unexpectedly changed installed policy", async () => {
    for (const installed of [
        "{",
        policy([grant]),
        policy([statement]),
        policy([grant, otherDeny]),
        policy([grant, statement, grant]),
        JSON.stringify({ Version: "2012-10-17", Statement: [grant, statement] }),
    ]) {
        const client = policyClient(policy(grant), installed);
        await assert.rejects(ensureLegacyVerificationDeny(client, publicBucket));
        assert.equal(client.state().reads, 2);
        assert.equal(client.state().writes, 1);
    }
});

test("migration accepts only the intended added deny, including MinIO's canonical scalar forms", async () => {
    const exact = { ...statement, Action: "s3:GetObject", Resource: requiredResources[0], Principal: { AWS: ["*"] } };
    await ensureLegacyVerificationDeny(policyClient(policy(grant), policy([grant, exact])), publicBucket);
    for (const change of [
        { Action: ["s3:GetObject", "s3:PutObject"] },
        { Resource: [requiredResources[0], "arn:aws:s3:::circles/*"] },
        { Principal: { AWS: ["*", "other"] } },
        { Principal: { AWS: "*", Service: "other" } },
        { NotResource: "unexpected" },
        { Condition: {} },
    ]) {
        const client = policyClient(policy(grant), policy([grant, { ...exact, ...change }]));
        await assert.rejects(ensureLegacyVerificationDeny(client, publicBucket), /installed legacy/);
    }
});
