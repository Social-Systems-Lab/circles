import crypto from "node:crypto";
import { getFcmConfig, type FcmConfig, type PushEnv } from "./config";
import type { PushNotificationCategoryKey, PushNotificationPayload } from "./types";
import type { WebPushSendOutcome } from "./web-push-adapter";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TOKEN_REFRESH_SKEW_MS = 60_000;

type CachedAccessToken = {
    accessToken: string;
    expiresAtMs: number;
};

const accessTokenCache = new Map<string, CachedAccessToken>();

export function clearFcmAccessTokenCache(): void {
    accessTokenCache.clear();
}

export function getAndroidChannelIdForCategory(category: PushNotificationCategoryKey): string {
    return `kamooni_${category}`;
}

function base64UrlEncode(input: Buffer | string): string {
    return Buffer.from(input).toString("base64url");
}

/**
 * Signs an RS256 OAuth2 JWT assertion for exchanging a Firebase service account
 * credential for an FCM HTTP v1 access token.
 */
export function createServiceAccountJwt(
    config: FcmConfig,
    nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64UrlEncode(
        JSON.stringify({
            iss: config.clientEmail,
            sub: config.clientEmail,
            scope: FCM_SCOPE,
            aud: OAUTH_TOKEN_URL,
            iat: nowSeconds,
            exp: nowSeconds + 3600,
        }),
    );
    const unsigned = `${header}.${claims}`;
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign(config.privateKey, "base64url");
    return `${unsigned}.${signature}`;
}

export type FcmFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export async function getFcmAccessToken(
    config: FcmConfig,
    deps?: { fetchImpl?: FcmFetchLike; nowMs?: () => number },
): Promise<string> {
    const nowMs = (deps?.nowMs ?? Date.now)();
    const cacheKey = `${config.projectId}:${config.clientEmail}`;
    const cached = accessTokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS > nowMs) {
        return cached.accessToken;
    }

    const assertion = createServiceAccountJwt(config, Math.floor(nowMs / 1000));
    const fetchImpl = deps?.fetchImpl ?? fetch;
    const response = await fetchImpl(OAUTH_TOKEN_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion,
        }).toString(),
    });

    if (!response.ok) {
        throw new Error(`FCM OAuth token exchange failed with HTTP ${response.status}`);
    }

    const json = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof json.access_token !== "string" || !json.access_token.trim()) {
        throw new Error("FCM OAuth token response did not contain access_token");
    }

    const expiresInSeconds =
        typeof json.expires_in === "number" && Number.isFinite(json.expires_in) && json.expires_in > 0
            ? json.expires_in
            : 3600;

    accessTokenCache.set(cacheKey, {
        accessToken: json.access_token,
        expiresAtMs: nowMs + expiresInSeconds * 1000,
    });

    return json.access_token;
}

export type FcmV1MessageBody = {
    message: {
        token: string;
        notification: {
            title: string;
            body: string;
        };
        data: Record<string, string>;
        android: {
            priority: "HIGH" | "NORMAL";
            ttl: string;
            notification: {
                channel_id: string;
                icon: string;
                color: string;
                tag?: string;
                notification_count?: number;
            };
        };
    };
};

export function buildFcmV1Message({
    token,
    payload,
    category,
    unreadCount,
    ttlSeconds = 3600,
}: {
    token: string;
    payload: PushNotificationPayload;
    category: PushNotificationCategoryKey;
    unreadCount?: number;
    ttlSeconds?: number;
}): FcmV1MessageBody {
    const safeTtl = Math.min(86_400, Math.max(60, Math.round(ttlSeconds)));
    const priority: "HIGH" | "NORMAL" =
        category === "messages" || category === "events" || category === "account" ? "HIGH" : "NORMAL";

    const data: Record<string, string> = {
        url: payload.url || "/",
        category,
    };
    if (payload.notificationId) {
        data.notificationId = payload.notificationId;
    }
    if (payload.tag) {
        data.tag = payload.tag;
    }

    const androidNotification: FcmV1MessageBody["message"]["android"]["notification"] = {
        channel_id: getAndroidChannelIdForCategory(category),
        icon: "ic_stat_kamooni",
        color: "#346f4c",
    };
    if (payload.tag) {
        androidNotification.tag = payload.tag;
    }
    if (typeof unreadCount === "number" && Number.isFinite(unreadCount) && unreadCount >= 0) {
        androidNotification.notification_count = Math.floor(unreadCount);
    }

    return {
        message: {
            token,
            notification: {
                title: payload.title || "Kamooni",
                body: payload.body || "You have a new update on Kamooni.",
            },
            data,
            android: {
                priority,
                ttl: `${safeTtl}s`,
                notification: androidNotification,
            },
        },
    };
}

function extractFcmErrorCode(errorBody: unknown): string | undefined {
    if (!errorBody || typeof errorBody !== "object") {
        return undefined;
    }
    const err = (errorBody as Record<string, unknown>).error;
    if (!err || typeof err !== "object") {
        return undefined;
    }
    const details = (err as Record<string, unknown>).details;
    if (Array.isArray(details)) {
        for (const item of details) {
            if (item && typeof item === "object" && typeof (item as Record<string, unknown>).errorCode === "string") {
                return (item as Record<string, unknown>).errorCode as string;
            }
        }
    }
    if (typeof (err as Record<string, unknown>).status === "string") {
        return (err as Record<string, unknown>).status as string;
    }
    return undefined;
}

export function classifyFcmError(
    statusCode: number,
    errorBody?: unknown,
): Exclude<WebPushSendOutcome, { outcome: "accepted" }> {
    const fcmCode = extractFcmErrorCode(errorBody);
    const errorCode = fcmCode || `http_${statusCode}`;

    if (fcmCode === "UNREGISTERED" || statusCode === 404 || statusCode === 410) {
        return {
            outcome: "permanent_revoke",
            statusCode,
            errorCode,
        };
    }

    if (fcmCode === "INVALID_ARGUMENT" && errorBody && typeof errorBody === "object") {
        const message = JSON.stringify(errorBody).toLowerCase();
        if (message.includes("registration token") || message.includes("not a valid fcm")) {
            return {
                outcome: "permanent_revoke",
                statusCode,
                errorCode,
            };
        }
    }

    if (
        statusCode === 429 ||
        (statusCode >= 500 && statusCode <= 599) ||
        fcmCode === "UNAVAILABLE" ||
        fcmCode === "INTERNAL" ||
        fcmCode === "QUOTA_EXCEEDED"
    ) {
        return {
            outcome: "retryable",
            statusCode,
            errorCode,
        };
    }

    if (statusCode === 401 || statusCode === 403 || fcmCode === "SENDER_ID_MISMATCH" || statusCode >= 400) {
        return {
            outcome: "config_error",
            statusCode,
            errorCode,
        };
    }

    return {
        outcome: "retryable",
        statusCode,
        errorCode,
    };
}

export type SendFcmOptions = {
    category: PushNotificationCategoryKey;
    unreadCount?: number;
    ttlSeconds?: number;
    env?: PushEnv;
    fetchImpl?: FcmFetchLike;
    nowMs?: () => number;
};

export async function sendFcmNotification(
    token: string,
    payload: PushNotificationPayload,
    options: SendFcmOptions,
): Promise<WebPushSendOutcome> {
    const fcmConfig = getFcmConfig(options.env);
    if (!fcmConfig) {
        return { outcome: "config_error", errorCode: "fcm_not_configured" };
    }

    if (!token || typeof token !== "string") {
        return { outcome: "permanent_revoke", statusCode: 400, errorCode: "missing_fcm_token" };
    }

    let accessToken: string;
    try {
        accessToken = await getFcmAccessToken(fcmConfig, {
            fetchImpl: options.fetchImpl,
            nowMs: options.nowMs,
        });
    } catch {
        return { outcome: "retryable", errorCode: "fcm_oauth_error" };
    }

    const body = buildFcmV1Message({
        token,
        payload,
        category: options.category,
        unreadCount: options.unreadCount,
        ttlSeconds: options.ttlSeconds,
    });

    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcmConfig.projectId)}/messages:send`;
    const fetchImpl = options.fetchImpl ?? fetch;

    try {
        const response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });

        if (response.ok) {
            return { outcome: "accepted", statusCode: response.status };
        }

        let errorBody: unknown;
        try {
            errorBody = await response.json();
        } catch {
            errorBody = undefined;
        }
        return classifyFcmError(response.status, errorBody);
    } catch {
        return { outcome: "retryable", errorCode: "fcm_network_error" };
    }
}
