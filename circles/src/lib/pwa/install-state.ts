export const PWA_INSTALL_DISMISSED_KEY = "kamooni_pwa_install_dismissed_v1";
export const PWA_INSTALL_DISMISS_EVENT = "kamooni:pwa-install-dismiss-changed";

export type InstallGuidanceMode = "installed" | "prompt" | "ios_manual" | "browser_manual" | "unsupported";
export type MobileInstallBannerMode = "hidden" | "android_prompt" | "ios_manual";

export type WindowLike = {
    matchMedia?: (query: string) => { matches: boolean };
    navigator?: {
        standalone?: boolean;
        userAgent?: string;
    };
    Capacitor?: {
        isNativePlatform?: () => boolean;
    };
};

/**
 * Detects whether the web app is running inside the native Capacitor Android shell.
 */
export function isNativeCapacitorApp(win?: WindowLike | null): boolean {
    if (!win) {
        return false;
    }

    try {
        if (win.Capacitor?.isNativePlatform?.() === true) {
            return true;
        }
    } catch {
        // Ignore bridge inspection failures.
    }

    return /KamooniAndroidApp\//i.test(win.navigator?.userAgent || "");
}

export type NavigatorLike = {
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
};

/**
 * Detects whether the web app is currently running in installed/standalone display mode
 * or inside the native Capacitor Android app shell.
 */
export function isStandaloneDisplayMode(win?: WindowLike | null): boolean {
    if (!win) {
        return false;
    }

    if (isNativeCapacitorApp(win)) {
        return true;
    }

    if (win.navigator?.standalone === true) {
        return true;
    }

    try {
        return Boolean(win.matchMedia?.("(display-mode: standalone)")?.matches);
    } catch {
        return false;
    }
}

/**
 * Detects iOS / iPadOS browsers (including iPadOS desktop-class Safari UA).
 */
export function isIosOrIpadOs(nav?: NavigatorLike | null): boolean {
    if (!nav) {
        return false;
    }

    const ua = nav.userAgent || "";
    if (/iPhone|iPad|iPod/i.test(ua)) {
        return true;
    }

    const isIpadDesktopUa =
        (nav.platform === "MacIntel" || /Macintosh/i.test(ua)) &&
        typeof nav.maxTouchPoints === "number" &&
        nav.maxTouchPoints > 1;

    return isIpadDesktopUa;
}

/**
 * Selects the non-intrusive install guidance state from browser capabilities.
 */
export function getInstallGuidanceMode({
    isStandalone,
    hasDeferredPrompt,
    isIos,
    isSupported,
}: {
    isStandalone: boolean;
    hasDeferredPrompt: boolean;
    isIos: boolean;
    isSupported: boolean;
}): InstallGuidanceMode {
    if (isStandalone) {
        return "installed";
    }

    if (!isSupported) {
        return "unsupported";
    }

    if (hasDeferredPrompt) {
        return "prompt";
    }

    if (isIos) {
        return "ios_manual";
    }

    return "browser_manual";
}

/**
 * Detects Android browsers / WebAPK contexts from the user agent string.
 */
export function isAndroidDevice(nav?: NavigatorLike | null): boolean {
    return /Android/i.test(nav?.userAgent || "");
}

const MOBILE_BANNER_EXCLUDED_PREFIXES = [
    "/login",
    "/signup",
    "/onboarding",
    "/verify-email",
    "/reset-password",
    "/forgot-password",
    "/chat",
];

/**
 * Prevents the install banner from covering auth flows, active chats, or subscription settings.
 */
export function isMobileInstallBannerRouteAllowed(pathname: string | null | undefined): boolean {
    if (!pathname) {
        return false;
    }

    if (pathname.endsWith("/settings/subscription")) {
        return false;
    }

    return !MOBILE_BANNER_EXCLUDED_PREFIXES.some(
        (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    );
}

/**
 * Determines whether and how to show the non-intrusive mobile install banner.
 */
export function getMobileInstallBannerMode({
    isAuthenticated,
    isStandalone,
    isDismissed,
    isSupported,
    isIos,
    isAndroid,
    hasDeferredPrompt,
    pathname,
    isSidePanelOpen = false,
}: {
    isAuthenticated: boolean;
    isStandalone: boolean;
    isDismissed: boolean;
    isSupported: boolean;
    isIos: boolean;
    isAndroid: boolean;
    hasDeferredPrompt: boolean;
    pathname: string | null | undefined;
    isSidePanelOpen?: boolean;
}): MobileInstallBannerMode {
    if (
        !isAuthenticated ||
        isStandalone ||
        isDismissed ||
        !isSupported ||
        Boolean(isSidePanelOpen) ||
        !isMobileInstallBannerRouteAllowed(pathname)
    ) {
        return "hidden";
    }

    if (isAndroid && hasDeferredPrompt) {
        return "android_prompt";
    }

    if (isIos) {
        return "ios_manual";
    }

    return "hidden";
}
