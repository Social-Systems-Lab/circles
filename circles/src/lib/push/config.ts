export type PushEnv = Record<string, string | undefined>;

export type PublicPushConfig = {
    enabled: boolean;
    dispatchEnabled: boolean;
    vapidPublicKey: string | null;
    nativeFcmEnabled: boolean;
    nativeFcmDispatchEnabled: boolean;
};

export type VapidConfig = {
    subject: string;
    publicKey: string;
    privateKey: string;
};

export type FcmConfig = {
    projectId: string;
    clientEmail: string;
    privateKey: string;
};

function isValidVapidSubject(value: string | undefined): value is string {
    if (!value) {
        return false;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return false;
    }
    if (trimmed.startsWith("mailto:")) {
        return trimmed.length > "mailto:".length && trimmed.includes("@");
    }
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === "https:";
    } catch {
        return false;
    }
}

export function getVapidConfig(env: PushEnv = process.env): VapidConfig | null {
    const subject = env.WEB_PUSH_VAPID_SUBJECT?.trim();
    const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
    const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim();

    if (!isValidVapidSubject(subject) || !publicKey || !privateKey) {
        return null;
    }

    return {
        subject,
        publicKey,
        privateKey,
    };
}

function normalizePrivateKey(value: string): string {
    return value.replace(/\\n/g, "\n").trim();
}

function parseServiceAccountJson(raw: string | undefined): FcmConfig | null {
    if (!raw) {
        return null;
    }

    const trimmed = raw.trim();
    if (!trimmed) {
        return null;
    }

    const candidates = [trimmed];
    if (!trimmed.startsWith("{")) {
        try {
            candidates.push(Buffer.from(trimmed, "base64").toString("utf8").trim());
        } catch {
            return null;
        }
    }

    for (const candidate of candidates) {
        if (!candidate.startsWith("{")) {
            continue;
        }
        try {
            const parsed = JSON.parse(candidate) as Record<string, unknown>;
            const projectId = typeof parsed.project_id === "string" ? parsed.project_id.trim() : "";
            const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
            const privateKey =
                typeof parsed.private_key === "string" ? normalizePrivateKey(parsed.private_key) : "";

            if (projectId && clientEmail && privateKey.includes("BEGIN")) {
                return { projectId, clientEmail, privateKey };
            }
        } catch {
            // Try next candidate or fall back to individual env vars.
        }
    }

    return null;
}

export function getFcmConfig(env: PushEnv = process.env): FcmConfig | null {
    const fromJson = parseServiceAccountJson(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (fromJson) {
        return fromJson;
    }

    const projectId = env.FIREBASE_PROJECT_ID?.trim();
    const clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim();
    const rawKey = env.FIREBASE_PRIVATE_KEY?.trim();
    const privateKey = rawKey ? normalizePrivateKey(rawKey) : "";

    if (!projectId || !clientEmail || !privateKey.includes("BEGIN")) {
        return null;
    }

    return {
        projectId,
        clientEmail,
        privateKey,
    };
}

export function isWebPushEnabled(env: PushEnv = process.env): boolean {
    if (env.WEB_PUSH_ENABLED !== "true") {
        return false;
    }
    return getVapidConfig(env) !== null;
}

export function isWebPushDispatchEnabled(env: PushEnv = process.env): boolean {
    return isWebPushEnabled(env) && env.WEB_PUSH_DISPATCH_ENABLED === "true";
}

export function isFcmPushEnabled(env: PushEnv = process.env): boolean {
    if (env.FCM_PUSH_ENABLED !== "true") {
        return false;
    }
    return getFcmConfig(env) !== null;
}

export function isFcmPushDispatchEnabled(env: PushEnv = process.env): boolean {
    return (
        isFcmPushEnabled(env) &&
        (env.FCM_PUSH_DISPATCH_ENABLED === "true" || env.WEB_PUSH_DISPATCH_ENABLED === "true")
    );
}

export function isAnyPushDispatchEnabled(env: PushEnv = process.env): boolean {
    return isWebPushDispatchEnabled(env) || isFcmPushDispatchEnabled(env);
}

export function getPublicPushConfig(env: PushEnv = process.env): PublicPushConfig {
    const enabled = isWebPushEnabled(env);
    const vapid = enabled ? getVapidConfig(env) : null;
    const nativeFcmEnabled = isFcmPushEnabled(env);

    return {
        enabled,
        dispatchEnabled: enabled && env.WEB_PUSH_DISPATCH_ENABLED === "true",
        vapidPublicKey: vapid?.publicKey ?? null,
        nativeFcmEnabled,
        nativeFcmDispatchEnabled: isFcmPushDispatchEnabled(env),
    };
}
