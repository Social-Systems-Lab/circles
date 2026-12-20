"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { isNativeCapacitorApp } from "@/lib/pwa/install-state";
import {
    resolveNativeDeepLinkPath,
    type CapacitorBridgeWindow,
    type CapacitorListenerHandle,
} from "@/lib/mobile/native-bridge";
import {
    getSystemPrefersDark,
    NATIVE_APP_CLASS,
    NATIVE_DARK_CLASS,
    NATIVE_STATUS_BAR_DARK_COLOR,
    NATIVE_STATUS_BAR_LIGHT_COLOR,
    NATIVE_THEME_CHANGE_EVENT,
    readNativeThemePreference,
    resolveNativeTheme,
} from "@/lib/mobile/native-theme";
import { setPendingClientShare, type NativeSharePayload } from "@/lib/mobile/native-share";

function dismissOpenDialog(): boolean {
    if (typeof document === "undefined") {
        return false;
    }

    const openDialog = document.querySelector('[role="dialog"][data-state="open"]');
    if (!openDialog) {
        return false;
    }

    const escapeEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
    });
    openDialog.dispatchEvent(escapeEvent);
    return true;
}

/**
 * Lightweight zero-dependency bridge connecting the live Kamooni web app to the
 * Capacitor Android shell when running inside the native app. No-ops in browsers.
 */
export function NativeAppBridge() {
    const router = useRouter();

    useEffect(() => {
        if (typeof window === "undefined") {
            return;
        }

        const win = window as CapacitorBridgeWindow;
        if (!isNativeCapacitorApp(win)) {
            return;
        }

        const root = document.documentElement;
        root.classList.add(NATIVE_APP_CLASS);

        const applyTheme = () => {
            const preference = readNativeThemePreference(window.localStorage);
            const resolved = resolveNativeTheme(preference, getSystemPrefersDark(window));
            const isDark = resolved === "dark";

            root.classList.toggle(NATIVE_DARK_CLASS, isDark);
            root.classList.toggle("dark", isDark);
            root.style.colorScheme = resolved;

            const statusBar = win.Capacitor?.Plugins?.StatusBar;
            if (statusBar) {
                try {
                    void statusBar.setOverlaysWebView?.({ overlay: false });
                    void statusBar.setBackgroundColor?.({
                        color: isDark ? NATIVE_STATUS_BAR_DARK_COLOR : NATIVE_STATUS_BAR_LIGHT_COLOR,
                    });
                    void statusBar.setStyle?.({ style: "DARK" });
                } catch {
                    // Ignore status bar plugin errors on older WebViews.
                }
            }

            const keyboard = win.Capacitor?.Plugins?.Keyboard;
            if (keyboard) {
                try {
                    void keyboard.setStyle?.({ style: isDark ? "DARK" : "LIGHT" });
                } catch {
                    // Ignore keyboard plugin errors on older WebViews.
                }
            }
        };

        applyTheme();

        let mediaQuery: MediaQueryList | null = null;
        const handleSystemChange = () => applyTheme();
        try {
            mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
            if (mediaQuery.addEventListener) {
                mediaQuery.addEventListener("change", handleSystemChange);
            } else {
                mediaQuery.addListener?.(handleSystemChange);
            }
        } catch {
            mediaQuery = null;
        }

        window.addEventListener(NATIVE_THEME_CHANGE_EVENT, applyTheme);

        const cleanupTheme = () => {
            window.removeEventListener(NATIVE_THEME_CHANGE_EVENT, applyTheme);
            if (mediaQuery) {
                if (mediaQuery.removeEventListener) {
                    mediaQuery.removeEventListener("change", handleSystemChange);
                } else {
                    mediaQuery.removeListener?.(handleSystemChange);
                }
            }
            root.classList.remove(NATIVE_APP_CLASS, NATIVE_DARK_CLASS, "dark");
            root.style.colorScheme = "";
        };

        const sharePlugin = win.Capacitor?.Plugins?.ShareBridge;
        const appPlugin = win.Capacitor?.Plugins?.App;
        if (!appPlugin && !sharePlugin) {
            return cleanupTheme;
        }

        let disposed = false;
        const handles: CapacitorListenerHandle[] = [];

        const register = async () => {
            try {
                if (sharePlugin) {
                    const shareHandle = await sharePlugin.addListener("shareReceived", (payload: NativeSharePayload) => {
                        if (payload) {
                            setPendingClientShare(payload);
                            router.push("/share");
                        }
                    });
                    if (disposed) {
                        void shareHandle.remove();
                    } else {
                        handles.push(shareHandle);
                    }

                    const pending = await sharePlugin.getPendingShare();
                    if (!disposed && pending?.share && window.location.pathname !== "/share") {
                        setPendingClientShare(pending.share as NativeSharePayload);
                        router.push("/share");
                    }
                }

                if (appPlugin) {
                    const urlHandle = await appPlugin.addListener("appUrlOpen", (event) => {
                        const targetPath = resolveNativeDeepLinkPath(event?.url, window.location.origin);
                        if (targetPath) {
                            router.push(targetPath);
                        }
                    });
                    if (disposed) {
                        void urlHandle.remove();
                    } else {
                        handles.push(urlHandle);
                    }

                    const backHandle = await appPlugin.addListener("backButton", (event) => {
                        if (dismissOpenDialog()) {
                            return;
                        }

                        if (event?.canGoBack && window.history.length > 1) {
                            window.history.back();
                            return;
                        }

                        void appPlugin.minimizeApp?.();
                    });
                    if (disposed) {
                        void backHandle.remove();
                    } else {
                        handles.push(backHandle);
                    }
                }
            } catch {
                // Ignore listener registration errors if native plugin is unavailable.
            }
        };

        void register();

        return () => {
            disposed = true;
            cleanupTheme();
            for (const handle of handles) {
                try {
                    void handle.remove();
                } catch {
                    // Ignore cleanup failures.
                }
            }
        };
    }, [router]);

    return null;
}
