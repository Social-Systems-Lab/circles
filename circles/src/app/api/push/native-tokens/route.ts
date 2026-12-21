import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { isFcmPushEnabled } from "@/lib/push/config";
import { assertSameOriginMutation } from "@/lib/push/csrf";
import { pushMutationRateLimiter } from "@/lib/push/rate-limit";
import {
    revokeNativePushSubscriptionForUser,
    upsertNativePushSubscription,
} from "@/lib/push/subscriptions";
import { validateNativePushTokenPayload } from "@/lib/push/validation";
import { readJsonBodyLimited } from "@/lib/security/bounded-input";

const MAX_TOKEN_BODY_BYTES = 4 * 1024;
const MUTATION_LIMIT = 20;
const MUTATION_WINDOW_MS = 10 * 60 * 1000;

export async function POST(req: NextRequest) {
    if (!isFcmPushEnabled()) {
        return NextResponse.json({ error: "Native Android push is disabled" }, { status: 404 });
    }

    const csrf = assertSameOriginMutation(req);
    if (!csrf.ok) {
        return NextResponse.json({ error: csrf.error }, { status: csrf.status });
    }

    const userDid = await getAuthenticatedUserDid();
    if (!userDid) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rate = pushMutationRateLimiter.check(`native-push-post:${userDid}`, MUTATION_LIMIT, MUTATION_WINDOW_MS);
    if (!rate.allowed) {
        return NextResponse.json(
            { error: "Too many push token updates. Please try again later." },
            { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
        );
    }

    const body = await readJsonBodyLimited(req, MAX_TOKEN_BODY_BYTES);
    if (!body.ok) {
        return NextResponse.json({ error: body.error }, { status: body.status });
    }

    const validated = validateNativePushTokenPayload(body.value);
    if (!validated.ok) {
        return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    try {
        const result = await upsertNativePushSubscription({
            userDid,
            token: validated.value.token,
            userAgentSummary: validated.value.userAgentSummary,
        });

        return NextResponse.json({
            subscriptionId: result.subscriptionId,
        });
    } catch (error) {
        console.error("Failed to save native push token:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

export async function DELETE(req: NextRequest) {
    const csrf = assertSameOriginMutation(req);
    if (!csrf.ok) {
        return NextResponse.json({ error: csrf.error }, { status: csrf.status });
    }

    const userDid = await getAuthenticatedUserDid();
    if (!userDid) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rate = pushMutationRateLimiter.check(`native-push-delete:${userDid}`, MUTATION_LIMIT, MUTATION_WINDOW_MS);
    if (!rate.allowed) {
        return NextResponse.json(
            { error: "Too many push token updates. Please try again later." },
            { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
        );
    }

    const body = await readJsonBodyLimited(req, MAX_TOKEN_BODY_BYTES);
    if (!body.ok) {
        return NextResponse.json({ error: body.error }, { status: body.status });
    }

    const validated = validateNativePushTokenPayload(body.value);
    if (!validated.ok) {
        return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    try {
        const result = await revokeNativePushSubscriptionForUser({
            userDid,
            token: validated.value.token,
            reason: "user_revoked",
        });

        return NextResponse.json({
            revoked: result.revoked,
        });
    } catch (error) {
        console.error("Failed to revoke native push token:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
