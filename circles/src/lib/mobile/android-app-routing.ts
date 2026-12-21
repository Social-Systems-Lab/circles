export const ANDROID_APP_DEFAULT_FEED_PATH = "/foryou";
export const ANDROID_APP_LOGIN_PATH = "/login";

const KAMOONI_ANDROID_UA_RE = /KamooniAndroidApp\//i;

/**
 * Detects requests originating from the Kamooni Capacitor Android shell
 * via the configured `appendUserAgent` marker.
 */
export function isKamooniAndroidUserAgent(userAgent: string | null | undefined): boolean {
    if (typeof userAgent !== "string") {
        return false;
    }

    return KAMOONI_ANDROID_UA_RE.test(userAgent);
}

export type AndroidAppEntryRedirectInput = {
    pathname: string;
    method: string;
    userAgent: string | null | undefined;
    isAuthenticated: boolean;
};

/**
 * Resolves the server-side entry redirect for the Kamooni Android app:
 * - Unauthenticated `GET /` -> `/login` (skips the public marketing homepage)
 * - Authenticated `GET /` or `GET /login` -> `/foryou` (full-screen feed)
 * - Never intercepts non-GET/HEAD requests (e.g. Server Actions or form POSTs)
 * - Never affects regular desktop/mobile web browsers
 */
export function resolveAndroidAppEntryRedirect({
    pathname,
    method,
    userAgent,
    isAuthenticated,
}: AndroidAppEntryRedirectInput): string | null {
    const normalizedMethod = method.toUpperCase();
    if (normalizedMethod !== "GET" && normalizedMethod !== "HEAD") {
        return null;
    }

    if (!isKamooniAndroidUserAgent(userAgent)) {
        return null;
    }

    if (pathname === "/") {
        return isAuthenticated ? ANDROID_APP_DEFAULT_FEED_PATH : ANDROID_APP_LOGIN_PATH;
    }

    if (pathname === ANDROID_APP_LOGIN_PATH && isAuthenticated) {
        return ANDROID_APP_DEFAULT_FEED_PATH;
    }

    return null;
}
