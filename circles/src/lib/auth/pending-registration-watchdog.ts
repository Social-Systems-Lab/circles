import type { PendingRegistrationOperationsStatus } from "@/lib/auth/pending-registration-monitoring";
import {
    WATCHDOG_ALERT_DEDUPE_MS,
    WATCHDOG_ALERT_RETRY_MAX_ATTEMPTS,
    WATCHDOG_ALERT_RETRY_WINDOW_MS,
    alertFingerprint,
    evaluateOnboardingWatchdog,
    normalizeWatchdogState,
    type WatchdogAlert,
    type WatchdogLevel,
    type WatchdogPauseResult,
    type WatchdogPendingAlert,
    type WatchdogState,
} from "@/lib/auth/pending-registration-watchdog-policy";
import type { RegistrationRoutingRecord } from "@/lib/auth/registration-routing";

export type { WatchdogPauseResult } from "@/lib/auth/pending-registration-watchdog-policy";

export type WatchdogRunResult = {
    success: boolean;
    status: "skipped" | WatchdogLevel;
    reasons: string[];
    pauseResult: WatchdogPauseResult;
    alertAttempted: boolean;
    alertDelivered: boolean | null;
};

export type PendingRegistrationWatchdogDependencies = {
    getStatus: () => Promise<PendingRegistrationOperationsStatus>;
    getState: () => Promise<WatchdogState>;
    saveState: (state: WatchdogState) => Promise<void>;
    pausePendingRegistration: (
        deploymentId: string,
        now: Date,
    ) => Promise<Exclude<WatchdogPauseResult, "not_requested">>;
    sendAlert: (alert: WatchdogAlert) => Promise<void>;
    alertConfigured: boolean;
    now: () => Date;
};

type ObservedRouting = Pick<RegistrationRoutingRecord, "mode" | "deploymentId"> &
    Partial<Pick<RegistrationRoutingRecord, "updatedAt" | "updatedBy">>;

type AlertDependencies = Pick<PendingRegistrationWatchdogDependencies, "sendAlert" | "alertConfigured">;

export type MonitoringFailureWatchdogDependencies = {
    getRouting: () => Promise<ObservedRouting>;
    deploymentId: string | null;
    getState: () => Promise<WatchdogState>;
    saveState: (state: WatchdogState) => Promise<void>;
    pausePendingRegistration: (
        deploymentId: string,
        now: Date,
    ) => Promise<Exclude<WatchdogPauseResult, "not_requested">>;
    sendAlert: PendingRegistrationWatchdogDependencies["sendAlert"];
    alertConfigured: boolean;
    now: () => Date;
};

type NotificationState = NonNullable<WatchdogState["notification"]>;

const RETIRED_REASONS = new Set([
    "old_pending_email",
    "elevated_unfinished_registrations",
    "excessive_unfinished_registrations",
]);

function notificationState(state: WatchdogState): NotificationState {
    if (state.notification) return state.notification;

    // lastAlertAt / lastAlertFingerprint always refer to an accepted delivery in schema v2.
    const [level, reasonList] = state.lastAlertFingerprint?.split(":") ?? [];
    const reasons = reasonList?.split(",").filter((reason) => !RETIRED_REASONS.has(reason)) ?? [];
    const pending = state.alertPending;
    const pendingReasons = pending?.reasons.filter((reason) => !RETIRED_REASONS.has(reason)) ?? [];
    const reported = level === "critical" && reasons.length > 0 && state.lastAlertAt instanceof Date;
    const critical =
        pending?.level === "critical" && pendingReasons.length
            ? {
                  reasons: [...new Set([...(reported ? reasons : []), ...pendingReasons])],
                  notifiedAt: pending.firstFailedAt,
                  reported,
              }
            : reported
              ? { reasons, notifiedAt: state.lastAlertAt, reported: true }
              : null;
    return {
        warningAt:
            pending && pending.level !== "critical" && pendingReasons.length
                ? pending.firstFailedAt
                : level !== "critical" && reasons.length
                  ? state.lastAlertAt
                  : null,
        critical,
        recoveryPending: null,
    };
}

function legacyQueuedPauseAt(routing: ObservedRouting, state: WatchdogState): Date | undefined {
    if (
        !state.notification &&
        state.alertPending?.pauseResult === "paused" &&
        routing.mode === "paused" &&
        routing.updatedBy === "onboarding-watchdog"
    )
        return routing.updatedAt;
    return undefined;
}

function unrecordedWatchdogPause(
    routing: ObservedRouting,
    state: WatchdogState,
    deploymentId: string | null,
): Date | undefined {
    if (
        !deploymentId ||
        routing.mode !== "paused" ||
        routing.updatedBy !== "onboarding-watchdog" ||
        !(routing.updatedAt instanceof Date)
    )
        return undefined;

    const handled = state.notification?.handledPauseAt;
    if (handled && handled >= routing.updatedAt) return undefined;
    // The v2 retry already carries the successful transition. Keep its existing budget.
    if (legacyQueuedPauseAt(routing, state)) return undefined;
    return routing.updatedAt;
}

function isDue(lastAt: Date | null, now: Date): boolean {
    return !lastAt || now.getTime() - lastAt.getTime() >= WATCHDOG_ALERT_DEDUPE_MS;
}

function mayRetry(alert: WatchdogPendingAlert, now: Date): boolean {
    return alert.attempts < WATCHDOG_ALERT_RETRY_MAX_ATTEMPTS && alert.expiresAt > now;
}

function isMonitoringEscalation(before: WatchdogPendingAlert, after: WatchdogAlert): boolean {
    return (
        before.level === "monitoring_unavailable" &&
        after.level === "critical" &&
        ((after.reasons.includes("monitoring_query_failed") && before.reasons.includes("monitoring_query_failed")) ||
            (after.reasons.includes("monitoring_unavailable_persistent") &&
                before.reasons.every((reason) => after.reasons.includes(reason))))
    );
}

async function notify(
    state: WatchdogState,
    sample: {
        level: WatchdogLevel;
        reasons: string[];
        criticalReasons: string[];
        monitoringAvailable: boolean;
        recoverySafe: boolean;
        routing: "pending" | "paused";
        pauseResult: WatchdogPauseResult;
        pauseAt?: Date;
    },
    dependencies: AlertDependencies,
    now: Date,
) {
    const { level, reasons, criticalReasons, routing, pauseResult } = sample;
    const notification = { ...notificationState(state) };
    if (sample.pauseAt) notification.handledPauseAt = sample.pauseAt;
    let pending = state.alertPending;
    if (pending?.reasons.some((reason) => RETIRED_REASONS.has(reason))) {
        const retained = pending.reasons.filter((reason) => !RETIRED_REASONS.has(reason));
        pending = retained.length
            ? { ...pending, reasons: retained, fingerprint: alertFingerprint(pending.level, retained) }
            : null;
    }

    const observedRouting =
        pauseResult === "paused" || pauseResult === "already_paused"
            ? "paused"
            : pauseResult === "not_pending"
              ? "unknown"
              : routing;
    const makeAlert = (alertLevel: WatchdogAlert["level"], alertReasons: string[]): WatchdogAlert => ({
        fingerprint: alertFingerprint(alertLevel, alertReasons),
        level: alertLevel,
        reasons: alertReasons,
        pauseResult,
        routing: observedRouting,
    });

    let alert: WatchdogAlert | null = null;
    if (notification.recoveryPending && !mayRetry(notification.recoveryPending, now)) {
        notification.recoveryPending = null;
        state = { ...state, lastAlertDeliveryStatus: "failed" };
    }
    const expired = Boolean(pending && !mayRetry(pending, now));
    if (expired) {
        pending = null;
        state = { ...state, lastAlertDeliveryStatus: "failed" };
    }
    const previousCritical = notification.critical;
    if (level === "critical") {
        const newReason = criticalReasons.some((reason) => !previousCritical?.reasons.includes(reason));
        // An incomplete sample cannot establish that a previously observed condition cleared.
        const currentReasons = sample.monitoringAvailable
            ? criticalReasons
            : [...new Set([...(previousCritical?.reasons ?? []), ...criticalReasons])].sort();
        const repeatDue = isDue(previousCritical?.notifiedAt ?? null, now);
        if (newReason || repeatDue || pauseResult === "paused") {
            alert = makeAlert("critical", reasons);
            notification.critical = {
                reasons: currentReasons,
                notifiedAt: now,
                reported: previousCritical?.reported ?? false,
            };
            if (pending && !isMonitoringEscalation(pending, alert)) pending = null;
        } else if (previousCritical) {
            notification.critical = { ...previousCritical, reasons: currentReasons };
        }
    } else if (
        previousCritical &&
        sample.monitoringAvailable &&
        sample.recoverySafe &&
        // Give an undelivered critical its original retry window, even if routing is paused.
        pending?.level !== "critical"
    ) {
        notification.critical = null;
        if (previousCritical.reported) {
            const queued = notification.recoveryPending;
            const resolved = [...new Set([...(queued?.reasons ?? []), ...previousCritical.reasons])];
            notification.recoveryPending = {
                firstFailedAt: now,
                lastAttemptAt: now,
                attempts: 0,
                expiresAt: new Date(now.getTime() + WATCHDOG_ALERT_RETRY_WINDOW_MS),
                ...queued,
                ...makeAlert("recovery", resolved),
            };
        }
    }

    if (!alert && pending && mayRetry(pending, now)) {
        alert = { ...pending, routing: observedRouting };
    }
    if (
        !alert &&
        level !== "critical" &&
        sample.monitoringAvailable &&
        sample.recoverySafe &&
        notification.recoveryPending
    ) {
        alert = { ...notification.recoveryPending, routing: observedRouting, pauseResult: "not_requested" };
    }
    if (
        !alert &&
        routing === "pending" &&
        (level === "warning" || level === "monitoring_unavailable") &&
        (!notification.critical || level === "monitoring_unavailable") &&
        isDue(notification.warningAt, now)
    ) {
        alert = makeAlert(level, reasons);
        notification.warningAt = now;
        pending = null;
    }

    const finish = (alertAttempted: boolean, alertDelivered: boolean | null) => ({
        state: { ...state, notification, alertPending: pending },
        alertAttempted,
        alertDelivered,
        retryExhausted: expired && !alert,
    });
    if (!alert) return finish(false, expired ? false : null);

    const isRecovery = alert.level === "recovery";
    const previous = isRecovery ? notification.recoveryPending : pending;
    if (dependencies.alertConfigured) {
        try {
            await dependencies.sendAlert(alert);
            state = {
                ...state,
                lastAlertFingerprint: alert.fingerprint,
                lastAlertAt: now,
                lastAlertDeliveryStatus: "delivered",
            };
            if (alert.level === "critical" && notification.critical) {
                notification.critical = { ...notification.critical, reported: true, notifiedAt: now };
            } else if (!isRecovery) {
                notification.warningAt = now;
            }
            if (isRecovery) notification.recoveryPending = null;
            else pending = null;
            return finish(true, true);
        } catch {
            // Keep the original retry window separate from notification deduplication.
        }
    }

    const sameDelivery =
        previous && (previous.fingerprint === alert.fingerprint || isMonitoringEscalation(previous, alert));
    const firstFailedAt = sameDelivery ? previous.firstFailedAt : now;
    const failed = {
        ...alert,
        firstFailedAt,
        lastAttemptAt: now,
        attempts: (sameDelivery ? previous.attempts : 0) + 1,
        expiresAt: new Date(firstFailedAt.getTime() + WATCHDOG_ALERT_RETRY_WINDOW_MS),
    };
    state = { ...state, lastAlertDeliveryStatus: "failed" };
    if (isRecovery) notification.recoveryPending = failed;
    else pending = failed;
    return finish(dependencies.alertConfigured, false);
}

function skipped(): WatchdogRunResult {
    return {
        success: true,
        status: "skipped",
        reasons: ["routing_not_pending"],
        pauseResult: "not_requested",
        alertAttempted: false,
        alertDelivered: null,
    };
}

async function contain(
    required: boolean,
    routing: Pick<RegistrationRoutingRecord, "mode" | "deploymentId">,
    deploymentId: string | null,
    dependencies: Pick<MonitoringFailureWatchdogDependencies, "pausePendingRegistration">,
    now: Date,
): Promise<WatchdogPauseResult> {
    if (!required || routing.mode !== "pending" || !deploymentId || routing.deploymentId !== deploymentId) {
        return "not_requested";
    }
    try {
        return await dependencies.pausePendingRegistration(deploymentId, now);
    } catch {
        return "failed";
    }
}

async function recordSample(
    state: WatchdogState,
    sample: Parameters<typeof notify>[1],
    dependencies: Pick<MonitoringFailureWatchdogDependencies, "saveState" | "sendAlert" | "alertConfigured">,
    now: Date,
    monitoringFailed = false,
): Promise<WatchdogRunResult> {
    const {
        state: nextState,
        alertAttempted,
        alertDelivered,
        retryExhausted,
    } = await notify(state, sample, dependencies, now);
    const reasons = [...sample.reasons];
    if (retryExhausted) reasons.push("alert_retry_exhausted");
    let stateSaved = true;
    try {
        await dependencies.saveState(nextState);
    } catch {
        stateSaved = false;
        reasons.push("watchdog_state_save_failed");
    }
    return {
        success:
            !monitoringFailed &&
            stateSaved &&
            sample.pauseResult !== "failed" &&
            (sample.level === "healthy" || dependencies.alertConfigured) &&
            alertDelivered !== false &&
            !nextState.alertPending &&
            !nextState.notification?.recoveryPending,
        status: sample.routing === "paused" ? "skipped" : sample.level,
        reasons,
        pauseResult: sample.pauseResult,
        alertAttempted,
        alertDelivered,
    };
}

export async function processPendingRegistrationMonitoringFailure(
    dependencies: MonitoringFailureWatchdogDependencies,
): Promise<WatchdogRunResult> {
    const now = dependencies.now();
    const routing = await dependencies.getRouting();
    if (routing.mode === "legacy") return skipped();

    const deploymentId = routing.mode === "pending" ? routing.deploymentId : dependencies.deploymentId;
    const previous = normalizeWatchdogState(await dependencies.getState(), deploymentId);
    const unrecordedPauseAt = unrecordedWatchdogPause(routing, previous, deploymentId);
    if (
        !unrecordedPauseAt &&
        routing.mode === "paused" &&
        !previous.alertPending &&
        !notificationState(previous).critical &&
        !notificationState(previous).recoveryPending
    )
        return skipped();

    const consecutiveMonitoringUnavailable = previous.consecutiveMonitoringUnavailable + 1;
    const level = unrecordedPauseAt || consecutiveMonitoringUnavailable >= 2 ? "critical" : "monitoring_unavailable";
    const reasons = unrecordedPauseAt
        ? ["automatic_pause_detected", "monitoring_query_failed"]
        : ["monitoring_query_failed"];
    const pauseAttemptAt = dependencies.now();
    const pauseResult = unrecordedPauseAt
        ? "paused"
        : await contain(level === "critical", routing, dependencies.deploymentId, dependencies, pauseAttemptAt);
    const pauseAt =
        unrecordedPauseAt ??
        (pauseResult === "paused" ? pauseAttemptAt : undefined) ??
        legacyQueuedPauseAt(routing, previous);
    return recordSample(
        {
            ...previous,
            consecutiveMonitoringUnavailable,
            lastAttemptAt: now,
            lastFailureAt: now,
            lastLevel: level,
            updatedAt: now,
        },
        {
            routing: routing.mode,
            level,
            reasons,
            criticalReasons: level === "critical" ? reasons : [],
            monitoringAvailable: false,
            recoverySafe: false,
            pauseResult,
            pauseAt,
        },
        dependencies,
        now,
        true,
    );
}

export async function processPendingRegistrationWatchdog(
    dependencies: PendingRegistrationWatchdogDependencies,
): Promise<WatchdogRunResult> {
    const now = dependencies.now();
    const status = await dependencies.getStatus();
    if (status.routing.mode === "legacy") return skipped();

    const deploymentId =
        status.routing.mode === "pending"
            ? status.routing.deploymentId
            : (status.runtime.registrationDeploymentId ?? null);
    const previous = normalizeWatchdogState(await dependencies.getState(), deploymentId);
    const notification = notificationState(previous);
    const unrecordedPauseAt = unrecordedWatchdogPause(status.routing, previous, deploymentId);
    if (
        !unrecordedPauseAt &&
        status.routing.mode === "paused" &&
        !previous.alertPending &&
        !notification.critical &&
        !notification.recoveryPending
    )
        return skipped();

    const evaluation = evaluateOnboardingWatchdog({
        status,
        previousState: previous,
        now,
        alertConfigured: dependencies.alertConfigured,
    });
    const pauseAttemptAt = dependencies.now();
    const pauseResult = unrecordedPauseAt
        ? "paused"
        : await contain(
              evaluation.shouldPause,
              status.routing,
              status.runtime.registrationDeploymentId ?? null,
              dependencies,
              pauseAttemptAt,
          );
    const pauseAt =
        unrecordedPauseAt ??
        (pauseResult === "paused" ? pauseAttemptAt : undefined) ??
        legacyQueuedPauseAt(status.routing, previous);
    return recordSample(
        evaluation.nextState,
        {
            ...evaluation,
            ...(unrecordedPauseAt
                ? {
                      level: "critical" as const,
                      reasons: ["automatic_pause_detected", ...evaluation.criticalReasons],
                      criticalReasons: ["automatic_pause_detected", ...evaluation.criticalReasons],
                  }
                : {}),
            routing: status.routing.mode,
            pauseResult,
            pauseAt,
        },
        dependencies,
        now,
    );
}
