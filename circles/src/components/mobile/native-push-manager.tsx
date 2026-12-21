"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAtom } from "jotai";
import { Bell, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authInfoAtom } from "@/lib/data/atoms";
import { dispatchNotificationRefresh } from "@/lib/client/notification-events";
import { isNativeCapacitorApp } from "@/lib/pwa/install-state";
import { resolveSafeNotificationUrl } from "@/lib/pwa/notification-click-url";
import { fetchPushConfig } from "@/lib/push/client-push";
import { triggerNativeHaptic, type CapacitorBridgeWindow, type CapacitorListenerHandle } from "@/lib/mobile/native-bridge";
import {
    clearDeliveredNativeNotifications,
    getNativePushPermissionState,
    NATIVE_PUSH_PROMPT_DISMISSED_KEY,
    registerNativeFcmTokenWithServer,
    requestNativePushOptIn,
    shouldShowNativePushPrompt,
} from "@/lib/mobile/native-push";

/**
 * Manages native Android FCM push registration, notification tap deep-link routing,
 * live badge refresh, and the post-signup/post-login notification opt-in prompt.
 * Completely no-ops outside the Kamooni Android app.
 */
export function NativePushManager() {
    const [authInfo] = useAtom(authInfoAtom);
    const pathname = usePathname();
    const router = useRouter();
    const [showPrompt, setShowPrompt] = useState(false);
    const [isBusy, setIsBusy] = useState(false);

    const isAuthenticated = authInfo.authStatus === "authenticated";

    // Register native listeners once when running inside the Android shell.
    useEffect(() => {
        if (typeof window === "undefined") {
            return;
        }
        const win = window as CapacitorBridgeWindow;
        const plugin = win.Capacitor?.Plugins?.PushNotifications;
        if (!isNativeCapacitorApp(win) || !plugin) {
            return;
        }

        let disposed = false;
        const handles: CapacitorListenerHandle[] = [];

        const setupListeners = async () => {
            try {
                const regHandle = await plugin.addListener("registration", (token: { value?: string }) => {
                    if (token?.value) {
                        void registerNativeFcmTokenWithServer(token.value);
                    }
                });
                const recvHandle = await plugin.addListener("pushNotificationReceived", () => {
                    dispatchNotificationRefresh({ reason: "native-push-received" });
                });
                const actionHandle = await plugin.addListener("pushNotificationActionPerformed", (action: any) => {
                    const rawUrl = action?.notification?.data?.url;
                    const safePath = resolveSafeNotificationUrl(rawUrl, window.location.origin);
                    dispatchNotificationRefresh({ reason: "native-push-opened" });
                    void clearDeliveredNativeNotifications();
                    router.push(safePath);
                });

                const created = [regHandle, recvHandle, actionHandle];
                if (disposed) {
                    for (const handle of created) {
                        void handle.remove();
                    }
                } else {
                    handles.push(...created);
                }
            } catch {
                // Ignore if native push plugin is unavailable in this build.
            }
        };

        void setupListeners();

        return () => {
            disposed = true;
            for (const handle of handles) {
                try {
                    void handle.remove();
                } catch {
                    // Ignore cleanup errors.
                }
            }
        };
    }, [router]);

    // Check permission after login/sign-up and either sync token or show opt-in prompt.
    useEffect(() => {
        if (typeof window === "undefined" || !isAuthenticated) {
            setShowPrompt(false);
            return;
        }
        const win = window as CapacitorBridgeWindow;
        const plugin = win.Capacitor?.Plugins?.PushNotifications;
        if (!isNativeCapacitorApp(win) || !plugin) {
            setShowPrompt(false);
            return;
        }

        let cancelled = false;

        const evaluate = async () => {
            const [config, permissionState] = await Promise.all([
                fetchPushConfig(),
                getNativePushPermissionState(),
            ]);

            if (cancelled) {
                return;
            }

            if (config.nativeFcmEnabled && permissionState === "granted") {
                setShowPrompt(false);
                try {
                    await plugin.register();
                } catch {
                    // Ignore if Google Play Services / Firebase is not yet configured in this build.
                }
                return;
            }

            let isDismissed = false;
            try {
                isDismissed = window.localStorage.getItem(NATIVE_PUSH_PROMPT_DISMISSED_KEY) === "1";
            } catch {
                isDismissed = false;
            }

            setShowPrompt(
                shouldShowNativePushPrompt({
                    isNativeApp: true,
                    isAuthenticated,
                    fcmEnabled: config.nativeFcmEnabled,
                    permissionState,
                    isDismissed,
                    pathname,
                }),
            );
        };

        void evaluate();

        return () => {
            cancelled = true;
        };
    }, [isAuthenticated, pathname]);

    if (!showPrompt) {
        return null;
    }

    const handleDismiss = () => {
        setShowPrompt(false);
        try {
            window.localStorage.setItem(NATIVE_PUSH_PROMPT_DISMISSED_KEY, "1");
        } catch {
            // Ignore storage errors.
        }
    };

    const handleEnable = async () => {
        setIsBusy(true);
        try {
            await triggerNativeHaptic("light");
            const result = await requestNativePushOptIn();
            setShowPrompt(false);
            if (!result.ok) {
                try {
                    window.localStorage.setItem(NATIVE_PUSH_PROMPT_DISMISSED_KEY, "1");
                } catch {
                    // Ignore storage errors.
                }
            }
        } finally {
            setIsBusy(false);
        }
    };

    return (
        <div
            className="fixed inset-x-4 bottom-[calc(68px+env(safe-area-inset-bottom,0px))] z-[350] mx-auto max-w-md rounded-2xl border border-border bg-card p-4 shadow-xl"
            role="dialog"
            aria-label="Enable notifications"
        >
            <button
                type="button"
                onClick={handleDismiss}
                className="absolute right-3 top-3 rounded-full p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="Dismiss notification prompt"
            >
                <X className="h-4 w-4" />
            </button>
            <div className="flex items-start gap-3 pr-6">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#346f4c]/15 text-[#346f4c]">
                    <Bell className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                    <h3 className="text-sm font-semibold leading-tight text-foreground">
                        Stay updated on Kamooni
                    </h3>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                        Turn on notifications so you never miss messages, event invites, or circle updates.
                    </p>
                </div>
            </div>
            <div className="mt-3 flex items-center gap-2">
                <Button
                    type="button"
                    size="sm"
                    className="flex-1 bg-[#346f4c] text-white hover:bg-[#28573b]"
                    onClick={() => void handleEnable()}
                    disabled={isBusy}
                >
                    {isBusy ? "Enabling..." : "Enable notifications"}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={handleDismiss} disabled={isBusy}>
                    Not now
                </Button>
            </div>
        </div>
    );
}
