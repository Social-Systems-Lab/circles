"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { isNativeCapacitorApp } from "@/lib/pwa/install-state";
import {
    resolveNativeDeepLinkPath,
    type CapacitorBridgeWindow,
    type CapacitorListenerHandle,
} from "@/lib/mobile/native-bridge";

const KAMOONI_STATUS_BAR_COLOR = "#346f4c";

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

        document.documentElement.classList.add("kamooni-native-app");

        const statusBar = win.Capacitor?.Plugins?.StatusBar;
        if (statusBar) {
            try {
                void statusBar.setOverlaysWebView?.({ overlay: false });
                void statusBar.setBackgroundColor?.({ color: KAMOONI_STATUS_BAR_COLOR });
                void statusBar.setStyle?.({ style: "DARK" });
            } catch {
                // Ignore status bar plugin errors on older WebViews.
            }
        }

        const appPlugin = win.Capacitor?.Plugins?.App;
        if (!appPlugin) {
            return () => {
                document.documentElement.classList.remove("kamooni-native-app");
            };
        }

        let disposed = false;
        const handles: CapacitorListenerHandle[] = [];

        const register = async () => {
            try {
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
            } catch {
                // Ignore listener registration errors if native plugin is unavailable.
            }
        };

        void register();

        return () => {
            disposed = true;
            document.documentElement.classList.remove("kamooni-native-app");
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
