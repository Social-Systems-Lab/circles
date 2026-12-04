"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useAtom } from "jotai";
import { Share, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authInfoAtom, sidePanelContentVisibleAtom } from "@/lib/data/atoms";
import {
    getMobileInstallBannerMode,
    isAndroidDevice,
    isIosOrIpadOs,
    isStandaloneDisplayMode,
    PWA_INSTALL_DISMISS_EVENT,
    PWA_INSTALL_DISMISSED_KEY,
} from "@/lib/pwa/install-state";
import { usePwaInstallPrompt } from "./pwa-lifecycle";

/**
 * Dismissible floating install prompt for signed-in mobile users in a browser tab.
 */
export function MobileInstallBanner() {
    const [authInfo] = useAtom(authInfoAtom);
    const [sidePanelContentVisible] = useAtom(sidePanelContentVisibleAtom);
    const pathname = usePathname();
    const { canPrompt, isInstalled, triggerInstall } = usePwaInstallPrompt();
    const [isMounted, setIsMounted] = useState(false);
    const [isStandalone, setIsStandalone] = useState(false);
    const [isIos, setIsIos] = useState(false);
    const [isAndroid, setIsAndroid] = useState(false);
    const [isSupported, setIsSupported] = useState(false);
    const [isDismissed, setIsDismissed] = useState(false);
    const [isPrompting, setIsPrompting] = useState(false);

    useEffect(() => {
        setIsMounted(true);
        if (typeof window === "undefined") {
            return;
        }

        const syncDismissed = () => {
            try {
                setIsDismissed(window.localStorage.getItem(PWA_INSTALL_DISMISSED_KEY) === "1");
            } catch {
                setIsDismissed(false);
            }
        };

        setIsStandalone(isStandaloneDisplayMode(window));
        setIsIos(isIosOrIpadOs(window.navigator));
        setIsAndroid(isAndroidDevice(window.navigator));
        setIsSupported("serviceWorker" in window.navigator);
        syncDismissed();

        window.addEventListener(PWA_INSTALL_DISMISS_EVENT, syncDismissed);
        return () => {
            window.removeEventListener(PWA_INSTALL_DISMISS_EVENT, syncDismissed);
        };
    }, []);

    const handleDismiss = () => {
        setIsDismissed(true);
        try {
            window.localStorage.setItem(PWA_INSTALL_DISMISSED_KEY, "1");
        } catch {
            // Ignore storage restrictions.
        }
        window.dispatchEvent(new Event(PWA_INSTALL_DISMISS_EVENT));
    };

    const handleInstall = async () => {
        setIsPrompting(true);
        try {
            await triggerInstall();
        } finally {
            setIsPrompting(false);
        }
    };

    if (!isMounted) {
        return null;
    }

    const mode = getMobileInstallBannerMode({
        isAuthenticated: authInfo.authStatus === "authenticated",
        isStandalone: isStandalone || isInstalled,
        isDismissed,
        isSupported,
        isIos,
        isAndroid,
        hasDeferredPrompt: canPrompt,
        pathname,
        isSidePanelOpen: Boolean(sidePanelContentVisible),
    });

    if (mode === "hidden") {
        return null;
    }

    return (
        <div
            className="fixed inset-x-3 z-[250] md:hidden"
            style={{ bottom: "calc(64px + env(safe-area-inset-bottom, 0px))" }}
        >
            <div
                role="region"
                aria-label="Install Kamooni app"
                className="flex items-center gap-3 rounded-xl border bg-white/95 p-3 shadow-lg backdrop-blur"
            >
                <img src="/icons/192.png" alt="Kamooni" className="h-9 w-9 shrink-0 rounded-lg" />
                {mode === "android_prompt" ? (
                    <>
                        <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold leading-tight text-foreground">Install Kamooni</p>
                            <p className="text-xs leading-snug text-muted-foreground">
                                Add to your home screen for app access and push alerts.
                            </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                            <Button type="button" size="sm" onClick={handleInstall} disabled={isPrompting}>
                                Install
                            </Button>
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8 shrink-0"
                                onClick={handleDismiss}
                                aria-label="Dismiss install banner"
                            >
                                <X className="h-4 w-4" />
                            </Button>
                        </div>
                    </>
                ) : (
                    <>
                        <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold leading-tight text-foreground">
                                Add Kamooni to Home Screen
                            </p>
                            <p className="text-xs leading-snug text-muted-foreground">
                                Tap Share <Share className="inline h-3.5 w-3.5 align-text-bottom" />, then Add to Home
                                Screen for app access and push alerts.
                            </p>
                        </div>
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 shrink-0"
                            onClick={handleDismiss}
                            aria-label="Dismiss install banner"
                        >
                            <X className="h-4 w-4" />
                        </Button>
                    </>
                )}
            </div>
        </div>
    );
}
