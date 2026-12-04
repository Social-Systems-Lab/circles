import { NextRequest, NextResponse } from "next/server";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/data/db";
import {
    getOperationsStatus,
    runtimeSummaryFromEnvironment,
    type PendingRegistrationOperationsStatus,
} from "@/lib/auth/pending-registration-monitoring";
import { getRegistrationRouting, type RegistrationRoutingRecord } from "@/lib/auth/registration-routing";
import {
    EMPTY_WATCHDOG_STATE,
    WATCHDOG_ALERT_DEDUPE_MS,
    WATCHDOG_ALERT_RETRY_MAX_ATTEMPTS,
    WATCHDOG_ALERT_RETRY_WINDOW_MS,
    type WatchdogAlert,
    type WatchdogState,
} from "@/lib/auth/pending-registration-watchdog-policy";
import { buildWatchdogAlertRequest, sendWatchdogAlert } from "@/lib/auth/pending-registration-watchdog-alert.mjs";
import {
    processPendingRegistrationMonitoringFailure,
    processPendingRegistrationWatchdog,
    type WatchdogPauseResult,
} from "@/lib/auth/pending-registration-watchdog";
import { pausePendingRegistrationForWatchdog } from "@/lib/auth/pending-registration-watchdog-control";

const WATCHDOG_STATE_ID = "onboarding-watchdog";
const WATCHDOG_LEASE_MS = 4 * 60_000;
type LeasedWatchdogState = WatchdogState & { runLease?: { token: string; expiresAt: Date } };
let emergencyDelivery: { startedAt: number; attempts: number; delivered: boolean; sending: boolean } | undefined;

class WatchdogRunInProgress extends Error {}

function authorized(request: NextRequest): boolean {
    const expected = process.env.CRON_SECRET;
    const supplied = request.headers.get("authorization");
    return Boolean(expected && supplied === `Bearer ${expected}`);
}

function isProductionDeployment(): boolean {
    try {
        return readFileSync("/app/.kamooni-deployment-role", "utf8").trim() === "production";
    } catch {
        return false;
    }
}

function alertRecipient(): string | null {
    const value = process.env.ONBOARDING_ALERT_EMAIL?.trim();
    if (!value || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return null;
    return value;
}

async function sendOperatorAlert(recipient: string, alert: WatchdogAlert): Promise<void> {
    await sendWatchdogAlert({
        request: buildWatchdogAlertRequest({
            recipient,
            origin: process.env.CIRCLES_URL,
            transport: process.env.EMAIL_TRANSPORT,
            token: process.env.POSTMARK_API_TOKEN?.trim(),
            sender: process.env.POSTMARK_SENDER_EMAIL?.trim(),
            alert,
        }),
    });
}

function stateCollection() {
    return getDb().then((db) => db.collection<LeasedWatchdogState>("onboardingWatchdogState"));
}

function statusForWatchdog(): Promise<PendingRegistrationOperationsStatus> {
    const runtime = runtimeSummaryFromEnvironment(process.env, { running: true });
    return getDb().then((db) =>
        getOperationsStatus(db, {
            usersDirectory: process.env.ONBOARDING_USERS_DIR || "/circles/users",
            runtimeSummary: JSON.stringify(runtime),
        }),
    );
}

async function pauseForWatchdog(
    deploymentId: string,
    now: Date,
): Promise<Exclude<WatchdogPauseResult, "not_requested">> {
    const collection = (await getDb()).collection<RegistrationRoutingRecord>("registrationRouting");
    return pausePendingRegistrationForWatchdog(collection, deploymentId, now);
}

async function notifyMonitoringFailure(recipient: string): Promise<boolean> {
    // During a database outage there is no durable notification state.
    const now = Date.now();
    if (!emergencyDelivery || now - emergencyDelivery.startedAt >= WATCHDOG_ALERT_DEDUPE_MS) {
        emergencyDelivery = { startedAt: now, attempts: 0, delivered: false, sending: false };
    }
    if (emergencyDelivery.delivered) return true;
    if (
        emergencyDelivery.sending ||
        emergencyDelivery.attempts >= WATCHDOG_ALERT_RETRY_MAX_ATTEMPTS ||
        now - emergencyDelivery.startedAt >= WATCHDOG_ALERT_RETRY_WINDOW_MS
    )
        return false;

    const delivery = emergencyDelivery;
    delivery.attempts += 1;
    delivery.sending = true;
    try {
        await sendOperatorAlert(recipient, {
            fingerprint: "monitoring_unavailable:monitoring_query_failed",
            level: "monitoring_unavailable",
            reasons: ["monitoring_query_failed"],
            routing: "unknown",
            pauseResult: "not_requested",
        });
        delivery.delivered = true;
        delivery.startedAt = Date.now();
        return true;
    } catch {
        return false;
    } finally {
        delivery.sending = false;
    }
}

export async function GET(request: NextRequest) {
    if (!authorized(request)) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!isProductionDeployment()) {
        return NextResponse.json({
            success: true,
            status: "skipped",
            reasons: ["non_production_deployment"],
            pauseResult: "not_requested",
            alertAttempted: false,
            alertDelivered: null,
        });
    }

    const recipient = alertRecipient();
    const token = randomUUID();
    let leaseExpiresAt: Date | null = null;
    let acquired = false;
    const getRouting = async () =>
        getRegistrationRouting((await getDb()).collection<RegistrationRoutingRecord>("registrationRouting"));
    const beforeLeaseExpiry = () => {
        if (!leaseExpiresAt || leaseExpiresAt.getTime() - Date.now() < 20_000) {
            throw new Error("watchdog run lease expired");
        }
    };
    const getState = async () => {
        const collection = await stateCollection();
        const now = new Date();
        leaseExpiresAt = new Date(now.getTime() + WATCHDOG_LEASE_MS);
        try {
            const state = await collection.findOneAndUpdate(
                {
                    _id: WATCHDOG_STATE_ID,
                    $or: [{ runLease: { $exists: false } }, { "runLease.expiresAt": { $lte: now } }],
                },
                { $set: { runLease: { token, expiresAt: leaseExpiresAt } } },
                { upsert: true, returnDocument: "after", projection: { runLease: 0 }, maxTimeMS: 5_000 },
            );
            acquired = true;
            return state ?? EMPTY_WATCHDOG_STATE;
        } catch (error) {
            // Upsert conflicts with the singleton _id when another invocation owns the lease.
            if ((error as { code?: number }).code === 11000) throw new WatchdogRunInProgress();
            throw error;
        }
    };
    const saveState = async ({ _id, ...state }: WatchdogState) => {
        beforeLeaseExpiry();
        const collection = await stateCollection();
        const result = await collection.updateOne({ _id, "runLease.token": token }, { $set: state });
        if (!result.matchedCount) throw new Error("watchdog run lease lost");
    };
    const dependencies = {
        getState,
        saveState,
        pausePendingRegistration: (deploymentId: string, now: Date) => {
            beforeLeaseExpiry();
            return pauseForWatchdog(deploymentId, now);
        },
        sendAlert: (alert: WatchdogAlert) => {
            beforeLeaseExpiry();
            if (!recipient) throw new Error("alert recipient unavailable");
            return sendOperatorAlert(recipient, alert);
        },
        alertConfigured: Boolean(recipient),
        now: () => new Date(),
    };
    const reply = (result: Awaited<ReturnType<typeof processPendingRegistrationWatchdog>>) =>
        NextResponse.json(result, { status: result.success ? 200 : 503 });
    const skipped = (reason: string) =>
        reply({
            success: true,
            status: "skipped",
            reasons: [reason],
            pauseResult: "not_requested",
            alertAttempted: false,
            alertDelivered: null,
        });

    try {
        if ((await getRouting()).mode === "legacy") return skipped("routing_not_pending");
        const state = await getState();
        const leasedDependencies = {
            ...dependencies,
            getState: async () => state,
        };
        try {
            return reply(
                await processPendingRegistrationWatchdog({
                    ...leasedDependencies,
                    getStatus: statusForWatchdog,
                }),
            );
        } catch {
            console.error("Onboarding watchdog monitoring failed");
            return reply(
                await processPendingRegistrationMonitoringFailure({
                    ...leasedDependencies,
                    getRouting,
                    deploymentId: process.env.REGISTRATION_DEPLOYMENT_ID || null,
                }),
            );
        }
    } catch (error) {
        if (error instanceof WatchdogRunInProgress) return skipped("watchdog_run_in_progress");
        const alertDelivered = recipient ? await notifyMonitoringFailure(recipient) : false;
        return NextResponse.json(
            {
                success: false,
                status: "monitoring_unavailable",
                reasons: ["monitoring_query_failed", "watchdog_state_unavailable"],
                alertDelivered,
            },
            { status: 503 },
        );
    } finally {
        if (acquired) {
            try {
                const collection = await stateCollection();
                await collection.updateOne(
                    { _id: WATCHDOG_STATE_ID, "runLease.token": token },
                    { $unset: { runLease: "" } },
                );
            } catch {
                console.error("Onboarding watchdog could not release its run lease");
            }
        }
    }
}
