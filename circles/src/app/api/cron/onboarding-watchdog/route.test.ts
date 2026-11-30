import assert from "node:assert/strict";
// @ts-expect-error Bun's runtime test module is available even though this repository does not install its types.
import { afterAll, beforeEach, mock, test } from "bun:test";
import { NextRequest } from "next/server";

const state = {
    role: "production",
    throwMonitoringFailure: false,
    monitoringFailureCalls: 0,
    databaseAvailable: true,
    alertFailure: false,
    alerts: [] as Array<{ To: string; Subject: string; TextBody: string }>,
    activeLease: false,
    processGate: null as Promise<void> | null,
    processCalls: 0,
};

mock.module("node:fs", () => ({
    readFileSync: () => `${state.role}\n`,
}));
mock.module("@/lib/data/db", () => ({
    getDb: async () => {
        if (!state.databaseAvailable) throw new Error("synthetic database unavailable");
        return {
            collection: (name: string) => {
                if (name === "registrationRouting") {
                    return {
                        findOne: async () => ({
                            _id: "registration-routing",
                            mode: "pending",
                            deploymentId: "production-onboarding-20261115-route-test-01",
                            updatedAt: new Date("2026-11-15T12:00:00.000Z"),
                            updatedBy: "test",
                        }),
                    };
                }
                if (name === "onboardingWatchdogState") {
                    return {
                        findOneAndUpdate: async () => {
                            if (state.activeLease) throw Object.assign(new Error("duplicate key"), { code: 11000 });
                            state.activeLease = true;
                            return null;
                        },
                        updateOne: async (_filter: unknown, update: { $unset?: unknown }) => {
                            if (update.$unset) state.activeLease = false;
                            return { matchedCount: 1 };
                        },
                    };
                }
                throw new Error("unexpected collection");
            },
        };
    },
}));
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
    assert.equal(input, "https://api.postmarkapp.com/email");
    state.alerts.push(JSON.parse(String(init?.body)));
    if (state.alertFailure) throw new Error("synthetic alert failure");
    return new Response(JSON.stringify({ ErrorCode: 0, MessageID: "synthetic-id" }));
}) as typeof fetch;
mock.module("@/lib/auth/pending-registration-monitoring", () => ({
    WATCHDOG_STATE_SCHEMA_VERSION: 1,
    WATCHDOG_STUCK_PROVISIONING_SECONDS: 600,
    getOperationsStatus: async () => {
        throw new Error("not used by the mocked processor");
    },
    runtimeSummaryFromEnvironment: () => ({ available: true }),
}));
mock.module("@/lib/auth/pending-registration-watchdog-control", () => ({
    pausePendingRegistrationForWatchdog: async () => "paused",
}));
mock.module("@/lib/auth/pending-registration-watchdog", () => ({
    processPendingRegistrationWatchdog: async () => {
        state.processCalls += 1;
        if (state.processGate) await state.processGate;
        if (state.throwMonitoringFailure) throw new Error("synthetic monitoring failure");
        return {
            success: true,
            status: "healthy",
            reasons: [],
            pauseResult: "not_requested",
            alertAttempted: false,
            alertDelivered: null,
        };
    },
    processPendingRegistrationMonitoringFailure: async (dependencies: {
        sendAlert: (alert: {
            fingerprint: string;
            level: "monitoring_unavailable";
            reasons: string[];
            pauseResult: "not_requested";
        }) => Promise<void>;
    }) => {
        state.monitoringFailureCalls += 1;
        let alertDelivered = true;
        try {
            await dependencies.sendAlert({
                fingerprint: "monitoring_unavailable:monitoring_query_failed",
                level: "monitoring_unavailable",
                reasons: ["monitoring_query_failed"],
                pauseResult: "not_requested",
            });
        } catch {
            alertDelivered = false;
        }
        return {
            success: false,
            status: "monitoring_unavailable",
            reasons: ["monitoring_query_failed"],
            pauseResult: "not_requested",
            alertAttempted: true,
            alertDelivered,
        };
    },
}));

const mutableEnv = process.env as Record<string, string | undefined>;
const originalCronSecret = mutableEnv.CRON_SECRET;
const originalAlertEmail = mutableEnv.ONBOARDING_ALERT_EMAIL;
const originalDeploymentId = mutableEnv.REGISTRATION_DEPLOYMENT_ID;
const testEmailEnvironment = {
    CIRCLES_URL: "https://kamooni.org",
    EMAIL_TRANSPORT: "postmark",
    POSTMARK_API_TOKEN: "synthetic-postmark-token",
    POSTMARK_SENDER_EMAIL: "sender@example.invalid",
};
const originalEmailEnvironment = Object.fromEntries(
    Object.keys(testEmailEnvironment).map((key) => [key, mutableEnv[key]]),
);
Object.assign(mutableEnv, testEmailEnvironment);
mutableEnv.CRON_SECRET = "synthetic-cron-secret";
mutableEnv.ONBOARDING_ALERT_EMAIL = "operator@example.invalid";
mutableEnv.REGISTRATION_DEPLOYMENT_ID = "production-onboarding-20261115-route-test-01";

const { GET } = await import("./route");

beforeEach(() => {
    state.throwMonitoringFailure = false;
    state.monitoringFailureCalls = 0;
    state.role = "production";
    state.databaseAvailable = true;
    state.alertFailure = false;
    state.alerts = [];
    state.processCalls = 0;
    state.activeLease = false;
    state.processGate = null;
    mutableEnv.CRON_SECRET = "synthetic-cron-secret";
    mutableEnv.ONBOARDING_ALERT_EMAIL = "operator@example.invalid";
    mutableEnv.REGISTRATION_DEPLOYMENT_ID = "production-onboarding-20261115-route-test-01";
});

function request(authorization?: string) {
    return new NextRequest("https://kamooni.org/api/cron/onboarding-watchdog", {
        headers: authorization ? { authorization } : {},
    });
}

test("watchdog rejects missing or incorrect CRON_SECRET authentication", async () => {
    assert.equal((await GET(request())).status, 401);
    assert.equal((await GET(request("Bearer wrong-secret"))).status, 401);
    delete mutableEnv.CRON_SECRET;
    assert.equal((await GET(request("Bearer synthetic-cron-secret"))).status, 401);
    assert.equal(state.processCalls, 0);
});

test("authenticated staging/development watchdog invocation is a safe no-op", async () => {
    state.role = "staging";
    const response = await GET(request("Bearer synthetic-cron-secret"));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, "skipped");
    assert.equal(state.processCalls, 0);
});

test("authenticated healthy watchdog invocation returns 200", async () => {
    const response = await GET(request("Bearer synthetic-cron-secret"));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        success: true,
        status: "healthy",
        reasons: [],
        pauseResult: "not_requested",
        alertAttempted: false,
        alertDelivered: null,
    });
});

test("monitoring failure returns 503 and sends only a sanitized fallback alert", async () => {
    state.throwMonitoringFailure = true;
    state.alertFailure = true;
    const response = await GET(request("Bearer synthetic-cron-secret"));
    assert.equal(response.status, 503);
    assert.equal(state.alerts.length, 1);
    assert.equal(state.alerts[0].To, "operator@example.invalid");
    assert.match(state.alerts[0].Subject, /WARNING.*MongoDB monitoring query/);
    const serialized = state.alerts[0].TextBody;
    assert.match(serialized, /Observed routing: unverified/);
    assert.doesNotMatch(serialized, /synthetic-cron-secret|operator@example\.invalid/);
    assert.equal(state.monitoringFailureCalls, 1);
});

test("overlapping cron requests share one monitoring and notification owner", async () => {
    let release = () => {};
    state.processGate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const first = GET(request("Bearer synthetic-cron-secret"));
    for (let attempt = 0; !state.processCalls && attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    try {
        assert.equal(state.processCalls, 1);
        const overlap = await GET(request("Bearer synthetic-cron-secret"));
        assert.equal(overlap.status, 200);
        assert.deepEqual((await overlap.json()).reasons, ["watchdog_run_in_progress"]);
        assert.equal(state.processCalls, 1);
        assert.equal(state.alerts.length, 0);
    } finally {
        release();
        await first;
    }
    assert.equal(state.activeLease, false);
});

test("a database outage reports 503 without emailing on every cron invocation", async () => {
    state.databaseAvailable = false;
    for (let run = 0; run < 3; run++) {
        const response = await GET(request("Bearer synthetic-cron-secret"));
        assert.equal(response.status, 503);
        assert.equal((await response.json()).alertDelivered, true);
    }
    assert.equal(state.alerts.length, 1);
});

afterAll(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEmailEnvironment)) {
        if (value === undefined) delete mutableEnv[key];
        else mutableEnv[key] = value;
    }
    if (originalCronSecret === undefined) delete mutableEnv.CRON_SECRET;
    else mutableEnv.CRON_SECRET = originalCronSecret;
    if (originalAlertEmail === undefined) delete mutableEnv.ONBOARDING_ALERT_EMAIL;
    else mutableEnv.ONBOARDING_ALERT_EMAIL = originalAlertEmail;
    if (originalDeploymentId === undefined) delete mutableEnv.REGISTRATION_DEPLOYMENT_ID;
    else mutableEnv.REGISTRATION_DEPLOYMENT_ID = originalDeploymentId;
});
