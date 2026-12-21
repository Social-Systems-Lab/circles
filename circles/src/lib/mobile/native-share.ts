import { isNativeCapacitorApp } from "@/lib/pwa/install-state";
import type { CapacitorBridgeWindow } from "./native-bridge";

export type SharedImagePayload = {
    name: string;
    mimeType: string;
    base64: string;
};

export type NativeSharePayload = {
    title?: string;
    text?: string;
    url?: string;
    image?: SharedImagePayload;
};

export type NormalizedSharedContent = {
    title: string;
    body: string;
    url: string;
    hasContent: boolean;
};

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const HTTP_URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/i;
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_SHARED_IMAGE_BYTES = 10 * 1024 * 1024;

let cachedPendingShare: NativeSharePayload | null = null;

export function setPendingClientShare(payload: NativeSharePayload | null): void {
    cachedPendingShare = payload;
}

export function getPendingClientShare(): NativeSharePayload | null {
    return cachedPendingShare;
}

export function clearPendingClientShare(): void {
    cachedPendingShare = null;
}

function cleanText(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    return value.replace(CONTROL_CHARS_RE, "").trim();
}

/**
 * Normalizes shared title, text, and URL (extracting an embedded http/https URL
 * from `text` when `url` is absent, which is how Android apps like WhatsApp and
 * Chrome populate `ACTION_SEND`).
 */
export function normalizeSharedContent(input: {
    title?: unknown;
    text?: unknown;
    url?: unknown;
}): NormalizedSharedContent {
    const rawTitle = cleanText(input.title);
    const rawText = cleanText(input.text);
    const rawUrl = cleanText(input.url);

    let extractedUrl = "";
    if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
        extractedUrl = rawUrl;
    } else if (rawText) {
        const match = rawText.match(HTTP_URL_RE);
        if (match) {
            extractedUrl = match[0];
        }
    }

    let body = rawText;
    if (extractedUrl && !body.includes(extractedUrl)) {
        body = body ? `${body}\n${extractedUrl}` : extractedUrl;
    }

    let title = rawTitle;
    if (!title && extractedUrl) {
        try {
            title = `Shared from ${new URL(extractedUrl).hostname.replace(/^www\./i, "")}`;
        } catch {
            title = "Shared link";
        }
    }

    return {
        title,
        body,
        url: extractedUrl,
        hasContent: Boolean(title || body || extractedUrl),
    };
}

/**
 * Safely converts a base64-encoded image received from Android `ShareBridgePlugin`
 * into a browser `File` instance after validating MIME type and decoded size (<= 10 MiB).
 */
export function base64ImageToFile(image: SharedImagePayload | undefined | null): File | null {
    if (!image || typeof image.base64 !== "string" || !image.base64.trim()) {
        return null;
    }

    const normalizedMime =
        image.mimeType?.trim().toLowerCase() === "image/jpg"
            ? "image/jpeg"
            : image.mimeType?.trim().toLowerCase() || "";

    if (!ALLOWED_IMAGE_MIME_TYPES.has(normalizedMime)) {
        return null;
    }

    const cleanB64 = image.base64.replace(/\s+/g, "");
    const approxBytes = Math.floor((cleanB64.length * 3) / 4);
    if (approxBytes === 0 || approxBytes > MAX_SHARED_IMAGE_BYTES) {
        return null;
    }

    try {
        const binary = Buffer.from(cleanB64, "base64");
        if (binary.byteLength === 0 || binary.byteLength > MAX_SHARED_IMAGE_BYTES) {
            return null;
        }
        const safeName = cleanText(image.name) || "shared-image.jpg";
        const bytes = new Uint8Array(binary);
        return new File([bytes], safeName, { type: normalizedMime });
    } catch {
        return null;
    }
}

export async function fetchPendingNativeShare(): Promise<NativeSharePayload | null> {
    if (typeof window === "undefined") {
        return null;
    }
    const win = window as CapacitorBridgeWindow;
    const plugin = win.Capacitor?.Plugins?.ShareBridge;
    if (!isNativeCapacitorApp(win) || !plugin) {
        return null;
    }
    try {
        const result = await plugin.getPendingShare();
        return result?.share ?? null;
    } catch {
        return null;
    }
}

export async function clearPendingNativeShare(): Promise<void> {
    clearPendingClientShare();
    if (typeof window === "undefined") {
        return;
    }
    const win = window as CapacitorBridgeWindow;
    const plugin = win.Capacitor?.Plugins?.ShareBridge;
    if (!isNativeCapacitorApp(win) || !plugin) {
        return;
    }
    try {
        await plugin.clearPendingShare();
    } catch {
        // Ignore cleanup errors.
    }
}
