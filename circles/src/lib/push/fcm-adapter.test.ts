import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { getFcmConfig, getPublicPushConfig, isAnyPushDispatchEnabled, isFcmPushDispatchEnabled, isFcmPushEnabled } from "./config";
import {
    buildFcmV1Message,
    classifyFcmError,
    clearFcmAccessTokenCache,
    createServiceAccountJwt,
    getAndroidChannelIdForCategory,
    sendFcmNotification,
} from "./fcm-adapter";
import { buildNativeFcmEndpoint, validateNativePushTokenPayload } from "./validation";

function generateTestServiceAccount() {
    const { privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
    });
    return {
        project_id: "kamooni-test-123",
        client_email: "firebase-adminsdk-test@kamooni-test-123.iam.gserviceaccount.com",
        private_key: privateKey,
    };
}

describe("FCM configuration and token validation", () => {
    it("parses FCM credentials from raw JSON, base64 JSON, or individual env vars", () => {
        const sa = generateTestServiceAccount();
        const rawJson = JSON.stringify(sa);
        const b64Json = Buffer.from(rawJson, "utf8").toString("base64");

        assert.equal(getFcmConfig({}) , null);
        assert.equal(isFcmPushEnabled({ FCM_PUSH_ENABLED: "true" }), false);

        const fromRaw = getFcmConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: rawJson });
        assert.equal(fromRaw?.projectId, sa.project_id);
        assert.equal(fromRaw?.clientEmail, sa.client_email);

        const fromB64 = getFcmConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: b64Json });
        assert.equal(fromB64?.projectId, sa.project_id);

        const fromFields = getFcmConfig({
            FIREBASE_PROJECT_ID: sa.project_id,
            FIREBASE_CLIENT_EMAIL: sa.client_email,
            FIREBASE_PRIVATE_KEY: sa.private_key.replace(/\n/g, "\\n"),
        });
        assert.equal(fromFields?.projectId, sa.project_id);
        assert.ok(fromFields?.privateKey.includes("\n"));

        const envEnabled = {
            FCM_PUSH_ENABLED: "true",
            FCM_PUSH_DISPATCH_ENABLED: "true",
            FIREBASE_SERVICE_ACCOUNT_JSON: rawJson,
        };
        assert.equal(isFcmPushEnabled(envEnabled), true);
        assert.equal(isFcmPushDispatchEnabled(envEnabled), true);
        assert.equal(isAnyPushDispatchEnabled(envEnabled), true);

        const pub = getPublicPushConfig(envEnabled);
        assert.equal(pub.nativeFcmEnabled, true);
        assert.equal(pub.nativeFcmDispatchEnabled, true);
        assert.equal(pub.enabled, false);
    });

    it("validates native Android FCM tokens strictly", () => {
        const token = "fcmToken_1234567890_abcdefghijklmnop";
        const ok = validateNativePushTokenPayload({
            token,
            platform: "android",
            userAgentSummary: "KamooniAndroidApp/1.0\nAndroid 15",
        });
        assert.equal(ok.ok, true);
        if (ok.ok) {
            assert.equal(ok.value.token, token);
            assert.equal(ok.value.platform, "android");
            assert.equal(ok.value.userAgentSummary, "KamooniAndroidApp/1.0 Android 15");
        }
        assert.equal(buildNativeFcmEndpoint(token), `fcm://android/${token}`);

        assert.equal(validateNativePushTokenPayload({ token: "short", platform: "android" }).ok, false);
        assert.equal(validateNativePushTokenPayload({ token: `${token} bad`, platform: "android" }).ok, false);
        assert.equal(validateNativePushTokenPayload({ token, platform: "ios" }).ok, false);
        assert.equal(validateNativePushTokenPayload(null).ok, false);
    });
});

describe("FCM HTTP v1 adapter", () => {
    it("builds Android notification message with category channel, icon, color, and badge count", () => {
        assert.equal(getAndroidChannelIdForCategory("messages"), "kamooni_messages");
        assert.equal(getAndroidChannelIdForCategory("events"), "kamooni_events");

        const msg = buildFcmV1Message({
            token: "device_token_1234567890_xyz",
            payload: {
                notificationId: "notif-1",
                title: "Kamooni",
                body: "You have a new message.",
                url: "/chat/room1",
                tag: "chat:room1",
            },
            category: "messages",
            unreadCount: 5,
            ttlSeconds: 600,
        });

        assert.equal(msg.message.android.priority, "HIGH");
        assert.equal(msg.message.android.ttl, "600s");
        assert.equal(msg.message.android.notification.channel_id, "kamooni_messages");
        assert.equal(msg.message.android.notification.icon, "ic_stat_kamooni");
        assert.equal(msg.message.android.notification.color, "#346f4c");
        assert.equal(msg.message.android.notification.tag, "chat:room1");
        assert.equal(msg.message.android.notification.notification_count, 5);
        assert.equal(msg.message.data.url, "/chat/room1");
        assert.equal(msg.message.data.category, "messages");
        assert.equal(msg.message.data.notificationId, "notif-1");
    });

    it("classifies FCM errors into revoke, retryable, and config_error outcomes", () => {
        assert.equal(
            classifyFcmError(404, { error: { details: [{ errorCode: "UNREGISTERED" }] } }).outcome,
            "permanent_revoke",
        );
        assert.equal(
            classifyFcmError(400, {
                error: { status: "INVALID_ARGUMENT", message: "The registration token is not a valid FCM token" },
            }).outcome,
            "permanent_revoke",
        );
        assert.equal(classifyFcmError(503, { error: { status: "UNAVAILABLE" } }).outcome, "retryable");
        assert.equal(classifyFcmError(429, { error: { status: "QUOTA_EXCEEDED" } }).outcome, "retryable");
        assert.equal(classifyFcmError(403, { error: { details: [{ errorCode: "SENDER_ID_MISMATCH" }] } }).outcome, "config_error");
    });

    it("exchanges a signed RS256 JWT and sends an FCM HTTP v1 message end-to-end", async () => {
        clearFcmAccessTokenCache();
        const sa = generateTestServiceAccount();
        const env = {
            FCM_PUSH_ENABLED: "true",
            FCM_PUSH_DISPATCH_ENABLED: "true",
            FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(sa),
        };

        const jwt = createServiceAccountJwt(getFcmConfig(env)!, 1_700_000_000);
        assert.equal(jwt.split(".").length, 3);

        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
            calls.push({ url, init });
            if (url === "https://oauth2.googleapis.com/token") {
                return new Response(JSON.stringify({ access_token: "ya29.mock-token", expires_in: 3600 }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }
            return new Response(JSON.stringify({ name: "projects/kamooni-test-123/messages/msg-1" }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        };

        const outcome1 = await sendFcmNotification(
            "device_token_1234567890_abc",
            { title: "Kamooni", body: "Hello Android", url: "/foryou" },
            { category: "events", unreadCount: 3, env, fetchImpl: mockFetch, nowMs: () => 1_700_000_000_000 },
        );
        assert.deepEqual(outcome1, { outcome: "accepted", statusCode: 200 });
        assert.equal(calls.length, 2);
        assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
        assert.equal(calls[1].url, `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`);

        const sentBody = JSON.parse(String(calls[1].init?.body));
        assert.equal(sentBody.message.android.notification.channel_id, "kamooni_events");
        assert.equal(sentBody.message.android.notification.notification_count, 3);

        // Second call reuses cached OAuth token (only 1 additional fetch call).
        const outcome2 = await sendFcmNotification(
            "device_token_1234567890_abc",
            { title: "Kamooni", body: "Second message", url: "/foryou" },
            { category: "messages", unreadCount: 4, env, fetchImpl: mockFetch, nowMs: () => 1_700_000_010_000 },
        );
        assert.deepEqual(outcome2, { outcome: "accepted", statusCode: 200 });
        assert.equal(calls.length, 3);
    });
});
