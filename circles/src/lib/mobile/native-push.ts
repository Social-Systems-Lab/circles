import { isNativeCapacitorApp } from "@/lib/pwa/install-state";
import type { CapacitorBridgeWindow, CapacitorListenerHandle, CapacitorPushNotificationsPlugin } from "./native-bridge";

export const NATIVE_PUSH_PROMPT_DISMISSED_KEY = "kamooni_native_push_prompt_dismissed_v1";
export const NATIVE_FCM_TOKEN_STORAGE_KEY = "kamooni_native_fcm_token_v1";
export const NATIVE_PUSH_STATE_CHANGE_EVENT = "kamooni:native-push-state-changed";

const EXCLUDED_PROMPT_PREFIXES = [
    "/login",
    "/signup",
    "/onboarding",
    "/verify-email",
    "/forgot-password",
    "/reset-password",
    "/logged-out",
];

export type NativePushPermissionState = "prompt" | "prompt-with-rationale" | "granted" | "denied" | "unsupported";

export function isNativePushPromptRouteAllowed(pathname: string | null | undefined): boolean {
    if (!pathname) {
        return false;
    }

    return !EXCLUDED_PROMPT_PREFIXES.some(
        (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    );
}

/**
 * Pure guard deciding whether to show the friendly in-app notification opt-in
 * prompt to Android app users after sign-up or login.
 */
export function shouldShowNativePushPrompt({
    isNativeApp,
    isAuthenticated,
    fcmEnabled,
    permissionState,
    isDismissed,
    pathname,
}: {
    isNativeApp: boolean;
    isAuthenticated: boolean;
    fcmEnabled: boolean;
    permissionState: NativePushPermissionState;
    isDismissed: boolean;
    pathname: string | null | undefined;
}): boolean {
    if (!isNativeApp || !isAuthenticated || !fcmEnabled || isDismissed) {
        return false;
    }

    if (permissionState !== "prompt" && permissionState !== "prompt-with-rationale") {
        return false;
    }

    return isNativePushPromptRouteAllowed(pathname);
}

export function readCachedNativeFcmToken(): string | null {
    if (typeof window === "undefined") {
        return null;
    }
    try {
        const value = window.localStorage.getItem(NATIVE_FCM_TOKEN_STORAGE_KEY);
        return value && value.trim() ? value.trim() : null;
    } catch {
        return null;
    }
}

export function saveCachedNativeFcmToken(token: string): void {
    if (typeof window === "undefined") {
        return;
    }
    try {
        window.localStorage.setItem(NATIVE_FCM_TOKEN_STORAGE_KEY, token);
        window.dispatchEvent(new Event(NATIVE_PUSH_STATE_CHANGE_EVENT));
    } catch {
        // Ignore storage restrictions.
    }
}

export function clearCachedNativeFcmToken(): void {
    if (typeof window === "undefined") {
        return;
    }
    try {
        window.localStorage.removeItem(NATIVE_FCM_TOKEN_STORAGE_KEY);
        window.dispatchEvent(new Event(NATIVE_PUSH_STATE_CHANGE_EVENT));
    } catch {
        // Ignore storage restrictions.
    }
}

export async function getNativePushPermissionState(): Promise<NativePushPermissionState> {
    if (typeof window === "undefined") {
        return "unsupported";
    }
    const win = window as CapacitorBridgeWindow;
    if (!isNativeCapacitorApp(win)) {
        return "unsupported";
    }
    const plugin = win.Capacitor?.Plugins?.PushNotifications;
    if (!plugin) {
        return "unsupported";
    }
    try {
        const status = await plugin.checkPermissions();
        const receive = status?.receive;
        if (
            receive === "granted" ||
            receive === "denied" ||
            receive === "prompt" ||
            receive === "prompt-with-rationale"
        ) {
            return receive;
        }
        return "prompt";
    } catch {
        return "unsupported";
    }
}

export async function registerNativeFcmTokenWithServer(
    token: string,
    fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
    if (!token || !token.trim()) {
        return false;
    }
    try {
        const response = await fetchImpl("/api/push/native-tokens", {
            method: "POST",
            credentials: "same-origin",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                token: token.trim(),
                platform: "android",
                userAgentSummary:
                    typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 140) : "KamooniAndroidApp",
            }),
        });
        if (!response.ok) {
            return false;
        }
        saveCachedNativeFcmToken(token.trim());
        return true;
    } catch {
        return false;
    }
}

const REGISTRATION_TIMEOUT_MS = 5000;

async function waitForNativeRegistrationToken(
    plugin: CapacitorPushNotificationsPlugin,
    timeoutMs: number = REGISTRATION_TIMEOUT_MS,
): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
    const handles: CapacitorListenerHandle[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        return await new Promise<{ ok: true; token: string } | { ok: false; message: string }>((resolve) => {
            const finish = (outcome: { ok: true; token: string } | { ok: false; message: string }) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                }
                resolve(outcome);
            };

            const setupAndRegister = async () => {
                try {
                    const regHandle = await plugin.addListener("registration", (event: { value?: string }) => {
                        const value = typeof event?.value === "string" ? event.value.trim() : "";
                        if (value) {
                            finish({ ok: true, token: value });
                        }
                    });
                    handles.push(regHandle);

                    const errHandle = await plugin.addListener("registrationError", () => {
                        finish({
                            ok: false,
                            message: "Firebase push registration failed on this device.",
                        });
                    });
                    handles.push(errHandle);

                    timer = setTimeout(() => {
                        const cached = readCachedNativeFcmToken();
                        if (cached) {
                            finish({ ok: true, token: cached });
                            return;
                        }
                        finish({
                            ok: false,
                            message: "Could not register this Android device for notifications. Try again shortly.",
                        });
                    }, timeoutMs);

                    await plugin.register();
                } catch {
                    finish({
                        ok: false,
                        message: "Could not register this Android device for notifications.",
                    });
                }
            };

            void setupAndRegister();
        });
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
        for (const handle of handles) {
            try {
                await handle.remove();
            } catch {
                // Ignore listener cleanup errors.
            }
        }
    }
}

export async function requestNativePushOptIn(deps?: {
    windowObj?: CapacitorBridgeWindow;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}): Promise<
    { ok: true; permission: "granted" } | { ok: false; reason: "unsupported" | "denied" | "error"; message: string }
> {
    const win =
        deps?.windowObj ??
        (typeof window !== "undefined" ? (window as CapacitorBridgeWindow) : undefined);
    if (!win) {
        return { ok: false, reason: "unsupported", message: "Notifications are unavailable." };
    }
    const plugin = win.Capacitor?.Plugins?.PushNotifications;
    if (!isNativeCapacitorApp(win) || !plugin) {
        return { ok: false, reason: "unsupported", message: "Native push plugin is unavailable." };
    }

    try {
        const result = await plugin.requestPermissions();
        if (result?.receive !== "granted") {
            return {
                ok: false,
                reason: "denied",
                message: "Notifications are blocked. You can enable them anytime in Android app settings.",
            };
        }

        const registration = await waitForNativeRegistrationToken(plugin, deps?.timeoutMs);
        if (!registration.ok) {
            return {
                ok: false,
                reason: "error",
                message: registration.message,
            };
        }

        const saved = await registerNativeFcmTokenWithServer(registration.token, deps?.fetchImpl);
        if (!saved) {
            return {
                ok: false,
                reason: "error",
                message: "Notifications were allowed on Android, but saving this device failed. Please try again.",
            };
        }

        if (typeof window !== "undefined") {
            window.dispatchEvent(new Event(NATIVE_PUSH_STATE_CHANGE_EVENT));
        }
        return { ok: true, permission: "granted" };
    } catch {
        return {
            ok: false,
            reason: "error",
            message: "Could not enable Android push notifications right now.",
        };
    }
}

export async function disableNativePushOnThisDevice(): Promise<boolean> {
    const token = readCachedNativeFcmToken();
    if (!token) {
        clearCachedNativeFcmToken();
        return true;
    }
    try {
        const response = await fetch("/api/push/native-tokens", {
            method: "DELETE",
            credentials: "same-origin",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                token,
                platform: "android",
            }),
        });
        clearCachedNativeFcmToken();
        return response.ok;
    } catch {
        return false;
    }
}

export async function revokeNativePushTokenOnLogout(): Promise<void> {
    if (typeof window === "undefined" || !isNativeCapacitorApp(window)) {
        return;
    }
    const token = readCachedNativeFcmToken();
    if (!token) {
        return;
    }
    try {
        await fetch("/api/push/native-tokens", {
            method: "DELETE",
            credentials: "same-origin",
            keepalive: true,
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                token,
                platform: "android",
            }),
        });
    } catch {
        // Logout must always continue even if token cleanup fails offline.
    } finally {
        clearCachedNativeFcmToken();
    }
}

export async function clearDeliveredNativeNotifications(): Promise<void> {
    if (typeof window === "undefined") {
        return;
    }
    const win = window as CapacitorBridgeWindow;
    if (!isNativeCapacitorApp(win)) {
        return;
    }
    try {
        await win.Capacitor?.Plugins?.PushNotifications?.removeAllDeliveredNotifications?.();
    } catch {
        // Ignore if unavailable on older devices.
    }
}
