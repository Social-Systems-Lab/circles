import { isNativeCapacitorApp, type WindowLike } from "@/lib/pwa/install-state";

export type CapacitorListenerHandle = {
    remove: () => Promise<void> | void;
};

export type CapacitorAppPlugin = {
    addListener: (
        eventName: "backButton" | "appUrlOpen",
        listenerFunc: (event: { canGoBack?: boolean; url?: string }) => void,
    ) => Promise<CapacitorListenerHandle> | CapacitorListenerHandle;
    minimizeApp?: () => Promise<void> | void;
};

export type CapacitorStatusBarPlugin = {
    setOverlaysWebView?: (options: { overlay: boolean }) => Promise<void> | void;
    setBackgroundColor?: (options: { color: string }) => Promise<void> | void;
    setStyle?: (options: { style: "DARK" | "LIGHT" | "DEFAULT" }) => Promise<void> | void;
};

export type CapacitorHapticsPlugin = {
    impact?: (options: { style: "LIGHT" | "MEDIUM" | "HEAVY" }) => Promise<void> | void;
    selectionChanged?: () => Promise<void> | void;
};

export type CapacitorKeyboardPlugin = {
    setStyle?: (options: { style: "DARK" | "LIGHT" | "DEFAULT" }) => Promise<void> | void;
};

export type CapacitorNotificationPermissionStatus = {
    receive?: "prompt" | "prompt-with-rationale" | "granted" | "denied";
};

export type CapacitorPushNotificationsPlugin = {
    checkPermissions: () => Promise<CapacitorNotificationPermissionStatus>;
    requestPermissions: () => Promise<CapacitorNotificationPermissionStatus>;
    register: () => Promise<void>;
    removeAllDeliveredNotifications?: () => Promise<void>;
    addListener: (
        eventName:
            | "registration"
            | "registrationError"
            | "pushNotificationReceived"
            | "pushNotificationActionPerformed",
        listenerFunc: (event: any) => void,
    ) => Promise<CapacitorListenerHandle> | CapacitorListenerHandle;
};

export type CapacitorShareBridgePlugin = {
    getPendingShare: () => Promise<{ share?: any | null }>;
    clearPendingShare: () => Promise<void>;
    addListener: (
        eventName: "shareReceived",
        listenerFunc: (payload: any) => void,
    ) => Promise<CapacitorListenerHandle> | CapacitorListenerHandle;
};

export type CapacitorBridgeWindow = WindowLike & {
    Capacitor?: {
        isNativePlatform?: () => boolean;
        Plugins?: {
            App?: CapacitorAppPlugin;
            StatusBar?: CapacitorStatusBarPlugin;
            Haptics?: CapacitorHapticsPlugin;
            Keyboard?: CapacitorKeyboardPlugin;
            PushNotifications?: CapacitorPushNotificationsPlugin;
            ShareBridge?: CapacitorShareBridgePlugin;
        };
    };
};

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const DEFAULT_ORIGIN = "https://kamooni.org";

/**
 * Validates an incoming deep link URL from the native Android shell and returns
 * a safe internal app path (`pathname + search + hash`), or `null` if rejected.
 */
export function resolveNativeDeepLinkPath(rawUrl: unknown, allowedOrigin: string = DEFAULT_ORIGIN): string | null {
    if (typeof rawUrl !== "string") {
        return null;
    }

    const trimmed = rawUrl.trim();
    if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || trimmed.startsWith("//")) {
        return null;
    }

    let base: URL;
    try {
        base = new URL(allowedOrigin);
    } catch {
        base = new URL(DEFAULT_ORIGIN);
    }

    if (trimmed.toLowerCase().startsWith("kamooni://")) {
        const rest = trimmed.slice("kamooni://".length);
        if (!rest || rest.startsWith("/")) {
            const normalized = rest.startsWith("/") ? rest : `/${rest}`;
            try {
                const candidate = new URL(normalized, base);
                if (candidate.origin !== base.origin) {
                    return null;
                }
                return `${candidate.pathname}${candidate.search}${candidate.hash}`;
            } catch {
                return null;
            }
        }

        try {
            const candidate = new URL(`/${rest}`, base);
            if (candidate.origin !== base.origin) {
                return null;
            }
            return `${candidate.pathname}${candidate.search}${candidate.hash}`;
        } catch {
            return null;
        }
    }

    let candidate: URL;
    try {
        candidate = new URL(trimmed);
    } catch {
        return null;
    }

    if (candidate.protocol !== "https:" && candidate.protocol !== "http:") {
        return null;
    }

    if (candidate.origin !== base.origin && candidate.origin !== DEFAULT_ORIGIN) {
        return null;
    }

    return `${candidate.pathname}${candidate.search}${candidate.hash}`;
}

/**
 * Triggers subtle native haptic feedback when running inside the Capacitor app.
 * Safely no-ops in regular browsers.
 */
export async function triggerNativeHaptic(style: "light" | "medium" | "selection" = "light"): Promise<void> {
    if (typeof window === "undefined") {
        return;
    }

    const win = window as CapacitorBridgeWindow;
    if (!isNativeCapacitorApp(win)) {
        return;
    }

    const haptics = win.Capacitor?.Plugins?.Haptics;
    if (!haptics) {
        return;
    }

    try {
        if (style === "selection" && haptics.selectionChanged) {
            await haptics.selectionChanged();
            return;
        }

        if (haptics.impact) {
            await haptics.impact({ style: style === "medium" ? "MEDIUM" : "LIGHT" });
        }
    } catch {
        // Ignore haptics errors on unsupported devices.
    }
}
