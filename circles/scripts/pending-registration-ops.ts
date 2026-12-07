import {
    inspectPendingRegistrationReconciliation,
    verifyCompletedAccountIntegrity,
} from "@/lib/auth/pending-registration-reconciliation";
import { getPendingRegistrationCollections } from "@/lib/auth/pending-registration";
import {
    ensureRegistrationRoutingRecord,
    getRegistrationRouting,
    setRegistrationMode,
    type RegistrationMode,
} from "@/lib/auth/registration-routing";
import {
    getOperationsStatus,
    getPendingRegistrationActivationReadiness,
} from "@/lib/auth/pending-registration-monitoring";
import crypto from "crypto";
import fs from "fs";
import { MongoClient, type Db } from "mongodb";

const command = process.argv[2];
const args = new Map<string, string>();
for (let index = 3; index < process.argv.length; index += 2) {
    const key = process.argv[index];
    const value = process.argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) throw new Error(`Invalid argument near ${key ?? "end"}`);
    args.set(key.slice(2), value);
}

const allowedTransitions = new Set(["legacy:paused", "paused:pending", "pending:paused", "paused:legacy"]);
const auditCollection = "pendingRegistrationAuditEvents";
const auditIndexName = "occurredAt_-1";

function authenticateRoutingOperator() {
    const expectedHex = process.env.REGISTRATION_ROUTING_OPERATOR_TOKEN_SHA256 || "";
    if (!/^[a-f0-9]{64}$/i.test(expectedHex)) {
        throw new Error("Routing operator authorization verifier is not configured");
    }
    const input = fs.readFileSync(0, "utf8");
    const suppliedToken = input.endsWith("\r\n")
        ? input.slice(0, -2)
        : input.endsWith("\n")
          ? input.slice(0, -1)
          : input;
    if (!suppliedToken || suppliedToken.length > 1024 || /[\r\n]/.test(suppliedToken)) {
        throw new Error("Routing operator authorization input is invalid");
    }
    const expected = Buffer.from(expectedHex, "hex");
    const supplied = crypto.createHash("sha256").update(suppliedToken).digest();
    if (!crypto.timingSafeEqual(expected, supplied)) throw new Error("Routing operator authorization failed");
}

function readAccountHandleFromStdin(): string {
    const input = fs.readFileSync(0, "utf8");
    const value = input.endsWith("\r\n") ? input.slice(0, -2) : input.endsWith("\n") ? input.slice(0, -1) : input;
    if (value.length < 3 || value.length > 20 || /[\r\n]/.test(value) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
        throw new Error("Invalid account lookup input");
    }
    return value;
}

async function getRecoveryActivationStatus(db: Db) {
    const now = new Date();
    const collectionNames = new Set(
        (await db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name),
    );
    if (!collectionNames.has("pendingRegistrations")) {
        return { pendingRegistrations: 0, recoverablePendingRegistrations: 0, unsafePendingRegistrations: 0 };
    }
    const registrations = db.collection("pendingRegistrations");
    const pending = await registrations.find({ status: { $ne: "provisioned" } }, { projection: { _id: 1 } }).toArray();
    const candidates = await registrations
        .find(
            {
                status: "email_verified",
                verifiedAt: { $type: "date" },
                verifiedContinuationExpiresAt: { $lte: now },
                expiresAt: { $gt: now },
                reservedDid: null,
                reconciliationRequiredAt: null,
                accountId: null,
                accountDid: null,
                provisionedAt: null,
                provisioningClaimHash: null,
            },
            { projection: { _id: 1 } },
        )
        .toArray();
    let recoverablePendingRegistrations = 0;
    for (const candidate of candidates) {
        const pendingRegistrationId = candidate._id.toString();
        const [reservation, correlatedAccount] = await Promise.all([
            collectionNames.has("pendingRegistrationDidReservations")
                ? db
                      .collection<{ _id: string }>("pendingRegistrationDidReservations")
                      .findOne({ _id: pendingRegistrationId })
                : null,
            collectionNames.has("circles")
                ? db.collection("circles").findOne({ "metadata.pendingRegistrationId": pendingRegistrationId })
                : null,
        ]);
        if (!reservation && !correlatedAccount) recoverablePendingRegistrations += 1;
    }
    return {
        pendingRegistrations: pending.length,
        recoverablePendingRegistrations,
        unsafePendingRegistrations: pending.length - recoverablePendingRegistrations,
    };
}

async function preparePendingRegistrationIndexes(db: Db) {
    const duplicateCorrelation = await db
        .collection("circles")
        .aggregate([
            { $match: { "metadata.pendingRegistrationId": { $type: "string" } } },
            { $group: { _id: "$metadata.pendingRegistrationId", count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $limit: 1 },
        ])
        .next();
    if (duplicateCorrelation) {
        throw new Error("Duplicate pending-registration account correlations require manual review");
    }

    const collections = await getPendingRegistrationCollections(db);
    await db
        .collection("pendingRegistrationProvisioningLocks")
        .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db
        .collection("pendingRegistrationFinalizationLocks")
        .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db
        .collection("circles")
        .createIndex(
            { "metadata.pendingRegistrationId": 1 },
            { unique: true, partialFilterExpression: { "metadata.pendingRegistrationId": { $type: "string" } } },
        );

    return {
        indexesReady: true,
        pendingRegistrations: await collections.registrations.countDocuments(),
        didReservations: await collections.didReservations.countDocuments(),
        accountsWithPendingRegistration: await db
            .collection("circles")
            .countDocuments({ "metadata.pendingRegistrationId": { $type: "string" } }),
    };
}

async function auditIndexStatus(db: Db) {
    const stats = await db.command({ collStats: auditCollection });
    const indexes = await db.collection(auditCollection).listIndexes().toArray();
    const hasKey = (index: (typeof indexes)[number], key: Record<string, number>) =>
        JSON.stringify(index.key) === JSON.stringify(key);
    if (
        !indexes.some((index) => hasKey(index, { pendingRegistrationId: 1, occurredAt: -1 })) ||
        !indexes.some((index) => hasKey(index, { expiresAt: 1 }) && index.expireAfterSeconds === 0)
    ) {
        throw new Error("Existing audit indexes could not be verified");
    }
    const target = indexes.find((index) => index.name === auditIndexName);
    if (target && (!hasKey(target, { occurredAt: -1 }) || target.unique || target.sparse ||
        target.hidden || target.partialFilterExpression || target.expireAfterSeconds !== undefined)) {
        throw new Error("Existing audit-time index conflicts with the approved definition");
    }
    const sizes = {
        documents: stats.count,
        dataBytes: stats.size,
        storageBytes: stats.storageSize,
        indexBytes: stats.totalIndexSize,
    };
    if (!Object.values(sizes).every((value) => Number.isSafeInteger(value) && value >= 0)) {
        throw new Error("Audit collection sizing is unavailable");
    }
    return { ...sizes, indexPresent: Boolean(target) };
}

async function setRoutineRouting(db: Db) {
    authenticateRoutingOperator();
    const owner = args.get("owner") || "";
    const at = args.get("at") || "";
    const expectedAt = new Date(at);
    const deploymentId = process.env.REGISTRATION_DEPLOYMENT_ID;
    if (!/^ops01-[a-f0-9]{32}$/.test(owner) || !deploymentId ||
        Number.isNaN(expectedAt.getTime()) || expectedAt.toISOString() !== at) {
        throw new Error("Invalid routine routing identity");
    }
    const action = args.get("action");
    const previousActor = args.get("previous-actor");
    if (action !== "resume" && action !== "contain" && action !== "seal" && (action !== "pause" || !previousActor)) {
        throw new Error("Invalid routine routing transition");
    }
    const resume = action === "resume";
    const fromPause = resume || action === "seal";
    const expectedActor = fromPause ? `${owner}:paused` : action === "contain" ? `${owner}:resumed` : previousActor || "";
    const phase = action === "pause" ? "paused" : resume ? "resumed" : "contained";
    const changed = await setRegistrationMode(
        {
            expectedMode: fromPause ? "paused" : "pending",
            expectedDeploymentId: fromPause ? null : deploymentId,
            expectedSnapshot: { updatedAt: expectedAt, updatedBy: expectedActor },
            mode: resume ? "pending" : "paused",
            deploymentId: resume ? deploymentId : null,
            updatedBy: `${owner}:${phase}`,
        },
        db.collection("registrationRouting"),
    );
    if (!changed) throw new Error("Routine routing compare-and-set rejected the observed state");
}

async function run(db: Db) {
    if (command === "inspect") {
        const usersDirectory = args.get("users-dir");
        if (!usersDirectory) throw new Error("--users-dir is required");
        const results = await inspectPendingRegistrationReconciliation(db, {
            usersDirectory,
            pendingRegistrationId: args.get("pending-id"),
        });
        console.log(JSON.stringify({ count: results.length, results }, null, 2));
        return;
    }
    if (command === "verify-provisioned-account") {
        const usersDirectory = args.get("users-dir");
        if (!usersDirectory) throw new Error("--users-dir is required");
        const result = await verifyCompletedAccountIntegrity(db, {
            handle: readAccountHandleFromStdin(),
            usersDirectory,
        });
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    if (command === "route-status") {
        console.log(JSON.stringify(await getRegistrationRouting(db.collection("registrationRouting")), null, 2));
        return;
    }
    if (command === "operations-status") {
        console.log(
            JSON.stringify(
                await getOperationsStatus(db, {
                    usersDirectory: args.get("users-dir"),
                    runtimeSummary: args.get("runtime-summary"),
                }),
                null,
                2,
            ),
        );
        return;
    }
    if (command === "activation-readiness") {
        console.log(JSON.stringify(await getPendingRegistrationActivationReadiness(db), null, 2));
        return;
    }
    if (command === "recovery-activation-status") {
        console.log(JSON.stringify(await getRecoveryActivationStatus(db), null, 2));
        return;
    }
    if (command === "prepare-indexes") {
        if (args.get("confirm") !== "PREPARE_PENDING_REGISTRATION_INDEXES") {
            throw new Error("Explicit index-preparation confirmation is required");
        }
        authenticateRoutingOperator();
        console.log(JSON.stringify(await preparePendingRegistrationIndexes(db), null, 2));
        return;
    }
    if (command === "routine-route") {
        await setRoutineRouting(db);
        return;
    }
    if (command === "audit-index-plan" || command === "prepare-audit-index") {
        if (command === "audit-index-plan") {
            console.log(JSON.stringify(await auditIndexStatus(db)));
            return;
        }
        if (args.get("confirm") !== "PREPARE_PENDING_REGISTRATION_AUDIT_INDEX") {
            throw new Error("Explicit audit-index preparation confirmation is required");
        }
        authenticateRoutingOperator();
        const routing = await getRegistrationRouting(db.collection("registrationRouting"));
        if (routing.mode !== "paused" || routing.deploymentId !== null ||
            !(routing.updatedAt instanceof Date) || Date.now() - routing.updatedAt.getTime() < 300_000) {
            throw new Error("Audit-index preparation requires drained paused routing");
        }
        const maxDocuments = Number(args.get("max-documents"));
        const maxStorageBytes = Number(args.get("max-storage-bytes"));
        const before = await auditIndexStatus(db);
        if (![maxDocuments, maxStorageBytes].every((value) => Number.isSafeInteger(value) && value >= 0) ||
            before.documents > maxDocuments || before.storageBytes > maxStorageBytes) {
            throw new Error("Audit collection exceeds the approved sizing limits");
        }
        if (!before.indexPresent) {
            await db.command({
                createIndexes: auditCollection,
                indexes: [{ key: { occurredAt: -1 }, name: auditIndexName }],
                maxTimeMS: 120_000,
            });
        }
        const after = await auditIndexStatus(db);
        if (!after.indexPresent) throw new Error("Audit-time index could not be verified");
        console.log(JSON.stringify(after));
        return;
    }
    if (command === "route-set") {
        if (args.get("confirm") !== "SET_REGISTRATION_ROUTE") throw new Error("Explicit confirmation is required");
        authenticateRoutingOperator();
        const actor = args.get("actor") || "operator-cli";
        const expectedMode = args.get("expected") as RegistrationMode;
        const mode = args.get("to") as RegistrationMode;
        if (
            !["legacy", "paused", "pending"].includes(expectedMode) ||
            !["legacy", "paused", "pending"].includes(mode)
        ) {
            throw new Error("Invalid routing mode");
        }
        if (!allowedTransitions.has(`${expectedMode}:${mode}`)) {
            throw new Error(`Unsupported routing transition: ${expectedMode} -> ${mode}`);
        }
        const deploymentArgument = args.get("deployment-id");
        const deploymentId = !deploymentArgument || deploymentArgument === "none" ? null : deploymentArgument;
        if (mode === "pending") {
            const configuredDeploymentId = process.env.REGISTRATION_DEPLOYMENT_ID;
            if (!configuredDeploymentId || deploymentId !== configuredDeploymentId) {
                throw new Error("Pending routing deployment id does not match REGISTRATION_DEPLOYMENT_ID");
            }
            const expectedDeployment = args.get("expected-deployment-sha256");
            if (crypto.createHash("sha256").update(configuredDeploymentId).digest("hex") !== expectedDeployment) {
                throw new Error("Activation deployment differs from the approved deployment");
            }
            const timestamp = args.get("expected-pause-at");
            const pauseActor = args.get("expected-pause-actor");
            const updatedAt = new Date(timestamp ?? "");
            if (!pauseActor?.trim() || Number.isNaN(updatedAt.getTime()) || updatedAt.toISOString() !== timestamp) {
                throw new Error("The exact observed pause timestamp and actor are required");
            }
            const changed = await setRegistrationMode(
                {
                    expectedMode,
                    expectedDeploymentId: null,
                    expectedSnapshot: { updatedAt, updatedBy: pauseActor },
                    mode,
                    deploymentId,
                    updatedBy: actor,
                },
                db.collection("registrationRouting"),
            );
            if (!changed) throw new Error("Reactivation rejected because the recorded pause changed");
        } else {
            if (deploymentId) throw new Error(`${mode} routing requires --deployment-id none`);
            const routing = await ensureRegistrationRoutingRecord(db, actor);
            const changed = await setRegistrationMode(
                { expectedMode, mode, deploymentId, updatedBy: actor },
                db.collection("registrationRouting"),
            );
            if (!changed) throw new Error(`Routing change rejected; current mode is ${routing.mode}`);
        }
        console.log(JSON.stringify(await getRegistrationRouting(db.collection("registrationRouting")), null, 2));
        return;
    }
    throw new Error(
        "Usage: inspect, verify-provisioned-account, route-status, operations-status, activation-readiness, recovery-activation-status, prepare-indexes, or route-set",
    );
}

async function main() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI is required");
    const options = command === "route-status" || command === "routine-route" || command === "audit-index-plan"
        ? { timeoutMS: 10_000 }
        : command === "prepare-audit-index" ? { timeoutMS: 130_000 } : {};
    const client = new MongoClient(uri, options);
    try {
        await client.connect();
        await run(client.db(process.env.CIRCLES_MONGODB_DATABASE || "circles"));
    } finally {
        await client.close();
    }
}

main().catch((error) => {
    if (command === "verify-provisioned-account") {
        console.error("Provisioned account verification failed safely.");
        process.exit(1);
    }
    if (["routine-route", "audit-index-plan", "prepare-audit-index"].includes(command)) {
        console.error("Protected operator command failed safely; verify current state before retrying.");
        process.exit(1);
    }
    const message = error instanceof Error ? error.message : "Operator command failed";
    console.error(/mongodb(?:\+srv)?:\/\//i.test(message) ? "Operator command failed during MongoDB access" : message);
    process.exit(1);
});
