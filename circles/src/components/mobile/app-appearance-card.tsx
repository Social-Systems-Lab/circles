"use client";

import { useEffect, useState } from "react";
import { Moon, Smartphone, Sun } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isNativeCapacitorApp } from "@/lib/pwa/install-state";
import { triggerNativeHaptic } from "@/lib/mobile/native-bridge";
import {
    getSystemPrefersDark,
    NATIVE_THEME_CHANGE_EVENT,
    type NativeThemePreference,
    readNativeThemePreference,
    resolveNativeTheme,
    writeNativeThemePreference,
} from "@/lib/mobile/native-theme";

const OPTIONS: Array<{
    value: NativeThemePreference;
    label: string;
    Icon: typeof Smartphone;
}> = [
    { value: "system", label: "System", Icon: Smartphone },
    { value: "light", label: "Light", Icon: Sun },
    { value: "dark", label: "Dark", Icon: Moon },
];

function useNativeAppThemeState() {
    const [isNativeApp, setIsNativeApp] = useState(false);
    const [preference, setPreference] = useState<NativeThemePreference>("system");
    const [systemPrefersDark, setSystemPrefersDark] = useState(false);

    useEffect(() => {
        if (typeof window === "undefined") {
            return;
        }

        if (!isNativeCapacitorApp(window)) {
            setIsNativeApp(false);
            return;
        }

        setIsNativeApp(true);

        const sync = () => {
            setPreference(readNativeThemePreference(window.localStorage));
            setSystemPrefersDark(getSystemPrefersDark(window));
        };

        sync();

        let mediaQuery: MediaQueryList | null = null;
        try {
            mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
            if (mediaQuery.addEventListener) {
                mediaQuery.addEventListener("change", sync);
            } else {
                mediaQuery.addListener?.(sync);
            }
        } catch {
            mediaQuery = null;
        }

        window.addEventListener(NATIVE_THEME_CHANGE_EVENT, sync);
        return () => {
            window.removeEventListener(NATIVE_THEME_CHANGE_EVENT, sync);
            if (mediaQuery) {
                if (mediaQuery.removeEventListener) {
                    mediaQuery.removeEventListener("change", sync);
                } else {
                    mediaQuery.removeListener?.(sync);
                }
            }
        };
    }, []);

    const selectPreference = (next: NativeThemePreference) => {
        setPreference(next);
        writeNativeThemePreference(next, typeof window !== "undefined" ? window : null);
        void triggerNativeHaptic("selection");
    };

    return {
        isNativeApp,
        preference,
        resolved: resolveNativeTheme(preference, systemPrefersDark),
        selectPreference,
    };
}

/**
 * Full appearance settings card shown exclusively inside the Kamooni Android app.
 */
export function AppAppearanceCard() {
    const { isNativeApp, preference, resolved, selectPreference } = useNativeAppThemeState();

    if (!isNativeApp) {
        return null;
    }

    const statusLabel =
        preference === "system"
            ? `Following device setting (currently ${resolved === "dark" ? "Dark" : "Light"}).`
            : `Always using ${resolved === "dark" ? "Dark" : "Light"} mode in this app.`;

    return (
        <Card>
            <CardHeader className="space-y-2 pb-5">
                <CardTitle className="text-2xl font-semibold tracking-tight">Appearance</CardTitle>
                <CardDescription className="max-w-2xl text-sm leading-6">
                    Choose Light, Dark, or follow your Android device theme. This setting applies only inside the
                    Kamooni Android app.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="App appearance">
                    {OPTIONS.map(({ value, label, Icon }) => {
                        const active = preference === value;
                        return (
                            <button
                                key={value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onClick={() => selectPreference(value)}
                                className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border px-3 py-3 text-sm font-medium transition-colors ${
                                    active
                                        ? "border-[#346f4c] bg-[#346f4c] text-white"
                                        : "border-border bg-card text-foreground hover:bg-accent"
                                }`}
                            >
                                <Icon className="h-4 w-4" aria-hidden="true" />
                                <span>{label}</span>
                            </button>
                        );
                    })}
                </div>
                <p className="text-xs text-muted-foreground">{statusLabel}</p>
            </CardContent>
        </Card>
    );
}

/**
 * Compact segmented theme toggle shown in the User Toolbox header exclusively inside
 * the Kamooni Android app.
 */
export function AppAppearanceInlineControl() {
    const { isNativeApp, preference, selectPreference } = useNativeAppThemeState();

    if (!isNativeApp) {
        return null;
    }

    return (
        <div
            className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 p-1"
            role="radiogroup"
            aria-label="App appearance"
        >
            {OPTIONS.map(({ value, label, Icon }) => {
                const active = preference === value;
                return (
                    <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => selectPreference(value)}
                        className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                            active
                                ? "bg-[#346f4c] text-white shadow-sm"
                                : "text-muted-foreground hover:text-foreground"
                        }`}
                    >
                        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{label}</span>
                    </button>
                );
            })}
        </div>
    );
}
