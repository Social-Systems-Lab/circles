import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { isAnyPushDispatchEnabled, isFcmPushDispatchEnabled, isWebPushDispatchEnabled } from "@/lib/push/config";
import { assertSameOriginMutation } from "@/lib/push/csrf";
import { sendFcmNotification } from "@/lib/push/fcm-adapter";
import { pushTestRateLimiter } from "@/lib/push/rate-limit";
import { getActivePushSubscriptionDocsForUser, revokePushSubscriptionById } from "@/lib/push/subscriptions";
import { sendWebPushNotification } from "@/lib/push/web-push-adapter";

export async function POST(req: NextRequest) {
    if (!isAnyPushDispatchEnabled()) {
        return NextResponse.json({ error: "Push dispatch is disabled" }, { status: 404 });
    }

    const csrf = assertSameOriginMutation(req);
    if (!csrf.ok) {
        return NextResponse.json({ error: csrf.error }, { status: csrf.status });
    }

    const userDid = await getAuthenticatedUserDid();
    if (!userDid) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rate = pushTestRateLimiter.check(`push-test:${userDid}`, 3, 10 * 60 * 1000);
    if (!rate.allowed) {
        return NextResponse.json(
            { error: "Test notification limit reached. Please try again later." },
            { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
        );
    }

    try {
        const subscriptions = await getActivePushSubscriptionDocsForUser(userDid);
        const testPayload = {
            title: "Kamooni",
            body: "Push notifications are working on this device.",
            url: "/",
            tag: "kamooni-push-test",
        };
        let accepted = 0;
        let revoked = 0;
        let failed = 0;

        for (const sub of subscriptions) {
            let outcome;
            if (sub.transport === "fcm_android") {
                if (!isFcmPushDispatchEnabled()) {
                    continue;
                }
                const fcmToken =
                    sub.fcmToken ||
                    (sub.endpoint.startsWith("fcm://android/") ? sub.endpoint.slice("fcm://android/".length) : "");
                outcome = await sendFcmNotification(fcmToken, testPayload, {
                    category: "account",
                    ttlSeconds: 300,
                });
            } else {
                if (!isWebPushDispatchEnabled()) {
                    continue;
                }
                outcome = await sendWebPushNotification(
                    { endpoint: sub.endpoint, keys: sub.keys },
                    testPayload,
                    { ttlSeconds: 300 },
                );
            }

            if (outcome.outcome === "accepted") {
                accepted += 1;
            } else if (outcome.outcome === "permanent_revoke" && sub._id) {
                await revokePushSubscriptionById(sub._id, outcome.errorCode);
                revoked += 1;
            } else {
                failed += 1;
            }
        }

        return NextResponse.json({
            attempted: subscriptions.length,
            accepted,
            revoked,
            failed,
        });
    } catch (error) {
        console.error("Failed to send test push notification:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
