export const WATCHDOG_ALERT_PRODUCTION_ORIGIN = "https://kamooni.org";

const POSTMARK_API_URL = "https://api.postmarkapp.com/email";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_REASON_PATTERN = /^[a-z0-9_]{1,64}$/;

const REASONS = {
    automatic_pause_detected: "Stored routing confirms an automatic pause that the watchdog had not recorded.",
    active_lock_in_flight: "A provisioning or finalization lock is active.",
    persistent_active_lock: "The same provisioning or finalization lock persisted across watchdog checks.",
    stuck_provisioning: "A provisioning record has stopped progressing.",
    manual_review_required: "Registration identity or credential evidence requires manual review.",
    reconciliation_in_progress: "Registration reconciliation is outstanding.",
    old_verified_continuation: "An email-verified registration is approaching continuation expiry.",
    isolated_email_failure: "A recent registration email failed.",
    email_failure_burst: "Registration email failures crossed the safety threshold.",
    provisioning_interrupted_recently: "A recent provisioning attempt was interrupted.",
    provisioning_interruption_burst: "Provisioning interruptions crossed the safety threshold.",
    deployment_id_mismatch: "Stored signup routing and deployment configuration disagree.",
    runtime_application_not_running: "The expected application runtime is unavailable.",
    runtime_email_transport_not_postmark: "The runtime email transport is not configured for Postmark.",
    runtime_altcha_not_configured: "The runtime ALTCHA configuration is missing.",
    runtime_postmark_not_configured: "The runtime Postmark configuration is incomplete.",
    runtime_pending_runtime_gates_incomplete: "Required pending-signup runtime gates are incomplete.",
    runtime_pending_runtime_deployment_id_mismatch:
        "The running application and stored routing have different deployment IDs.",
    runtime_paused_runtime_state_ambiguous: "The paused runtime configuration is inconsistent.",
    runtime_routing_unavailable: "The watchdog could not verify runtime routing.",
    manual_review_unavailable: "The watchdog could not complete the bounded identity review.",
    bounded_monitoring_unavailable: "A bounded registration, lock or audit check could not complete.",
    monitoring_unavailable: "One or more safety checks could not complete.",
    monitoring_unavailable_persistent: "Required safety checks failed on consecutive runs.",
    monitoring_query_failed: "The watchdog could not complete its MongoDB monitoring query.",
    alert_recipient_unavailable: "The operator alert recipient is missing or invalid.",
    watchdog_canary: "This is a test of the production watchdog email transport.",
};

export class WatchdogAlertCanaryError extends Error {
    constructor(code) {
        super(code);
        this.name = "WatchdogAlertCanaryError";
        this.code = SAFE_REASON_PATTERN.test(code) ? code : "canary_failed";
    }
}

function requiredLine(value, code) {
    if (typeof value !== "string" || !value || /[\r\n]/.test(value)) {
        throw new WatchdogAlertCanaryError(code);
    }
    return value;
}

function productionOrigin(value) {
    if (value !== WATCHDOG_ALERT_PRODUCTION_ORIGIN) {
        throw new WatchdogAlertCanaryError("production_origin_mismatch");
    }
    return value;
}

function buildWatchdogAlertMessage({ level, reasons, pauseResult, routing, origin }) {
    const safeReasons = Array.isArray(reasons)
        ? [...new Set(reasons.filter((reason) => typeof reason === "string" && Object.hasOwn(REASONS, reason)))]
        : [];
    const headline = safeReasons[0] ? REASONS[safeReasons[0]].replace(/\.$/, "") : "Review watchdog status";
    const severity = level === "critical" ? "CRITICAL" : level === "recovery" ? "RECOVERY" : "WARNING";
    const safeRouting = routing === "pending" || routing === "paused" ? routing : "unverified";
    const autoPause = pauseResult === "paused";
    const subjectPrefix = autoPause ? "Signup automatically paused. " : severity === "RECOVERY" ? "Cleared. " : "";
    const routingSummary = autoPause
        ? "The watchdog automatically paused signup."
        : pauseResult === "failed"
          ? "The watchdog could not confirm the automatic pause. Check routing immediately."
          : pauseResult === "not_pending"
            ? "Routing changed during the pause attempt. Verify the current mode."
            : "No automatic pause was applied by this notification.";
    const nextAction =
        severity === "RECOVERY"
            ? safeRouting === "paused"
                ? "The reported critical condition cleared. Signup remains paused. Verify the production onboarding runbook prerequisites before authorizing reactivation."
                : "The reported critical condition cleared. This message does not certify a successful onboarding reactivation."
            : severity === "CRITICAL"
              ? "Check production onboarding status and follow the runbook for the reported condition. Verify routing, locks and reconciliation before authorizing any reactivation."
              : safeReasons.includes("watchdog_canary")
                ? "Confirm this message arrived with the expected sender and subject. No operator intervention is required."
                : "Review production onboarding status and the reported condition. Escalate if the condition persists or new safety checks fail.";

    return {
        Subject: `[Kamooni onboarding ${severity}] ${subjectPrefix}${headline} (routing: ${safeRouting})`,
        TextBody: [
            `Severity: ${severity}`,
            `Observed routing: ${safeRouting}`,
            routingSummary,
            ...(severity === "RECOVERY" ? ["Previously reported conditions"] : []),
            ...safeReasons.map((reason) => `- ${REASONS[reason]}`),
            "",
            nextAction,
            origin,
        ].join("\n"),
    };
}

export function buildWatchdogAlertRequest({ origin, transport, token, sender, recipient, alert }) {
    const safeOrigin = productionOrigin(requiredLine(origin, "missing_production_origin"));
    if (transport !== "postmark") throw new WatchdogAlertCanaryError("email_transport_not_postmark");
    const safeToken = requiredLine(token, "missing_postmark_token");
    if (/\s/.test(safeToken)) throw new WatchdogAlertCanaryError("invalid_postmark_token");
    const safeSender = requiredLine(sender, "missing_postmark_sender");
    const safeRecipient = requiredLine(recipient, "missing_alert_recipient");
    if (!EMAIL_PATTERN.test(safeRecipient) || safeRecipient.length > 254) {
        throw new WatchdogAlertCanaryError("invalid_alert_recipient");
    }

    return {
        token: safeToken,
        body: {
            From: safeSender,
            To: safeRecipient,
            ...buildWatchdogAlertMessage({ ...alert, origin: safeOrigin }),
        },
    };
}

export function buildWatchdogAlertCanaryRequest(configuration) {
    return buildWatchdogAlertRequest({
        ...configuration,
        alert: { level: "warning", reasons: ["watchdog_canary"], pauseResult: "not_requested", routing: "unknown" },
    });
}

export async function sendWatchdogAlert({ request, fetchImpl = globalThis.fetch }) {
    let response;
    try {
        response = await fetchImpl(POSTMARK_API_URL, {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "X-Postmark-Server-Token": request.token,
                "User-Agent": "Kamooni-Onboarding-Watchdog/1.0",
            },
            body: JSON.stringify(request.body),
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
        });
    } catch {
        throw new WatchdogAlertCanaryError("postmark_request_failed");
    }

    let responseBody;
    try {
        responseBody = await response.json();
    } catch {
        throw new WatchdogAlertCanaryError("postmark_invalid_response");
    }
    if (!response.ok) {
        throw new WatchdogAlertCanaryError(
            `postmark_http_${Number.isInteger(response.status) ? response.status : "error"}`,
        );
    }
    if (responseBody?.ErrorCode !== 0) {
        throw new WatchdogAlertCanaryError("postmark_rejected_message");
    }
    if (typeof responseBody?.MessageID !== "string" || !responseBody.MessageID) {
        throw new WatchdogAlertCanaryError("postmark_missing_message_id");
    }

    return {
        accepted: true,
        transport: "postmark",
        messageIdPresent: true,
    };
}

async function readInputLines(stream) {
    let value = "";
    for await (const chunk of stream) value += chunk;
    if (value.length > 4096) throw new WatchdogAlertCanaryError("input_too_large");
    const lines = value.endsWith("\n") ? value.slice(0, -1).split("\n") : value.split("\n");
    if (lines.length !== 5) throw new WatchdogAlertCanaryError("invalid_input_shape");
    return lines;
}

export async function runWatchdogAlertCanary({ stdin = process.stdin, fetchImpl = globalThis.fetch } = {}) {
    const [origin, transport, token, sender, recipient] = await readInputLines(stdin);
    return sendWatchdogAlert({
        request: buildWatchdogAlertCanaryRequest({ origin, transport, token, sender, recipient }),
        fetchImpl,
    });
}

export async function runWatchdogAlertCanaryCli() {
    try {
        const result = await runWatchdogAlertCanary();
        console.log(JSON.stringify(result));
        return 0;
    } catch (error) {
        const code = error instanceof WatchdogAlertCanaryError ? error.code : "canary_failed";
        console.error(`Onboarding watchdog alert canary failed: ${code}`);
        process.exitCode = 1;
        return 1;
    }
}
