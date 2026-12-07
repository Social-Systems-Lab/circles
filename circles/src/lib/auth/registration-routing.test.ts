import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
    getRegistrationRouting,
    isRegistrationModeAllowed,
    setRegistrationMode,
    type RegistrationRoutingRecord,
} from "@/lib/auth/registration-routing";

function harness(initial: RegistrationRoutingRecord | null = null) {
    let record = initial;
    return {
        async createIndex() {
            return "mode";
        },
        async findOne(filter: any) {
            return record && record._id === filter._id ? { ...record } : null;
        },
        async findOneAndUpdate(filter: any, update: any) {
            if (!record || record._id !== filter._id || record.mode !== filter.mode) return null;
            if ("deploymentId" in filter) {
                const expected = filter.deploymentId;
                if (expected && typeof expected === "object") {
                    if (!("deploymentId" in record) || record.deploymentId !== expected.$eq) return null;
                } else if (record.deploymentId !== expected) return null;
            }
            if (filter.updatedAt && record.updatedAt.getTime() !== filter.updatedAt.getTime()) return null;
            if (filter.updatedBy && record.updatedBy !== filter.updatedBy) return null;
            record = { ...record, ...update.$set };
            return { ...record };
        },
        get record() {
            return record;
        },
    };
}

async function main() {
    const legacyAction = readFileSync("src/components/forms/signup/actions.ts", "utf8");
    const pendingRuntime = readFileSync("src/lib/auth/pending-registration-runtime.ts", "utf8");
    assert.match(legacyAction, /await assertRegistrationMode\("legacy"\)/);
    assert.match(pendingRuntime, /await assertRegistrationMode\("pending"\)/);
    assert.match(
        pendingRuntime,
        /pendingRegistrationFinalizationLocks/,
        "pending finalization uses a cross-instance lock before membership side effects",
    );
    const empty = harness();
    assert.equal((await getRegistrationRouting(empty as any)).mode, "legacy");
    assert.equal(await isRegistrationModeAllowed("legacy", empty as any), true, "missing control fails safe to legacy");
    assert.equal(await isRegistrationModeAllowed("pending", empty as any), false);

    const records = harness({
        _id: "registration-routing",
        mode: "legacy",
        deploymentId: null,
        updatedAt: new Date(0),
        updatedBy: "test",
    });
    assert.equal(
        await setRegistrationMode(
            { expectedMode: "pending", mode: "paused", deploymentId: null, updatedBy: "test" },
            records as any,
        ),
        false,
        "compare-and-set rejects a stale operator transition",
    );
    assert.equal(
        await setRegistrationMode(
            { expectedMode: "legacy", mode: "paused", deploymentId: null, updatedBy: "test" },
            records as any,
        ),
        true,
    );
    assert.equal(await isRegistrationModeAllowed("legacy", records as any), false, "paused blocks legacy");
    assert.equal(await isRegistrationModeAllowed("pending", records as any), false, "paused blocks pending");
    assert.equal(
        await setRegistrationMode(
            { expectedMode: "paused", mode: "pending", deploymentId: null, updatedBy: "test" },
            records as any,
        ),
        false,
        "pending mode requires a deployment id",
    );
    assert.equal(
        await setRegistrationMode(
            { expectedMode: "paused", mode: "pending", deploymentId: "release-123", updatedBy: "test" },
            records as any,
        ),
        true,
    );
    const originalDeployment = process.env.REGISTRATION_DEPLOYMENT_ID;
    process.env.REGISTRATION_DEPLOYMENT_ID = "another-release";
    assert.equal(await isRegistrationModeAllowed("pending", records as any), false, "mixed deployment fails closed");
    process.env.REGISTRATION_DEPLOYMENT_ID = "release-123";
    assert.equal(await isRegistrationModeAllowed("pending", records as any), true);
    const deploymentScoped = harness({
        _id: "registration-routing",
        mode: "pending",
        deploymentId: "release-123",
        updatedAt: new Date(0),
        updatedBy: "test",
    });
    assert.equal(
        await setRegistrationMode(
            {
                expectedMode: "pending",
                mode: "paused",
                deploymentId: null,
                expectedDeploymentId: "another-release",
                updatedBy: "watchdog-test",
            },
            deploymentScoped as any,
        ),
        false,
        "deployment-scoped CAS rejects a different pending deployment",
    );
    assert.equal(
        await setRegistrationMode(
            {
                expectedMode: "pending",
                mode: "paused",
                deploymentId: null,
                expectedDeploymentId: "release-123",
                updatedBy: "watchdog-test",
            },
            deploymentScoped as any,
        ),
        true,
        "watchdog can pause the exact evaluated deployment",
    );
    const pause: RegistrationRoutingRecord = {
        _id: "registration-routing",
        mode: "paused",
        deploymentId: null,
        updatedAt: new Date("2026-01-03T12:00:00.000Z"),
        updatedBy: "rehearsal-operator",
    };
    const resume = {
        expectedMode: "paused" as const,
        expectedDeploymentId: null,
        expectedSnapshot: { updatedAt: new Date(pause.updatedAt), updatedBy: pause.updatedBy },
        mode: "pending" as const,
        deploymentId: "release-123",
        updatedBy: "rehearsal-operator",
    };
    for (const changed of [
        { ...pause, updatedAt: new Date(pause.updatedAt.getTime() + 1) },
        { ...pause, updatedBy: "other-operator" },
        { ...pause, deploymentId: "other-release" },
        null,
    ]) {
        const paused = harness(changed);
        assert.equal(await setRegistrationMode(resume, paused as any), false);
        assert.deepEqual(paused.record, changed);
    }
    const originalPause = harness(pause);
    assert.equal(await setRegistrationMode(resume, originalPause as any), true);
    assert.equal(originalPause.record?.mode, "pending");
    assert.equal(originalPause.record?.deploymentId, "release-123");
    if (originalDeployment === undefined) delete process.env.REGISTRATION_DEPLOYMENT_ID;
    else process.env.REGISTRATION_DEPLOYMENT_ID = originalDeployment;
    console.log("registration-routing tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
