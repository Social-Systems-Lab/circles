export type NativeThemePreference = "system" | "light" | "dark";
export type ResolvedNativeTheme = "light" | "dark";

export const NATIVE_THEME_STORAGE_KEY = "kamooni_native_theme_preference_v1";
export const NATIVE_THEME_CHANGE_EVENT = "kamooni:native-theme-changed";
export const NATIVE_APP_CLASS = "kamooni-native-app";
export const NATIVE_DARK_CLASS = "kamooni-native-dark";
export const NATIVE_STATUS_BAR_LIGHT_COLOR = "#346f4c";
export const NATIVE_STATUS_BAR_DARK_COLOR = "#162b1f";

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem">;
type WindowThemeLike = {
    localStorage?: StorageWriter;
    dispatchEvent?: (event: Event) => boolean;
};
type MatchMediaLike = {
    matchMedia?: (query: string) => { matches: boolean };
};

/**
 * Normalizes a persisted or incoming theme preference to `"system" | "light" | "dark"`.
 */
export function parseNativeThemePreference(value: unknown): NativeThemePreference {
    if (value === "light" || value === "dark" || value === "system") {
        return value;
    }

    return "system";
}

/**
 * Resolves the effective light/dark appearance given the user's preference and
 * the device's current `prefers-color-scheme: dark` state.
 */
export function resolveNativeTheme(
    preference: NativeThemePreference,
    systemPrefersDark: boolean,
): ResolvedNativeTheme {
    if (preference === "light") {
        return "light";
    }

    if (preference === "dark") {
        return "dark";
    }

    return systemPrefersDark ? "dark" : "light";
}

/**
 * Safely reads the saved Android app theme preference, defaulting to `"system"`.
 */
export function readNativeThemePreference(storage?: StorageReader | null): NativeThemePreference {
    if (!storage) {
        return "system";
    }

    try {
        return parseNativeThemePreference(storage.getItem(NATIVE_THEME_STORAGE_KEY));
    } catch {
        return "system";
    }
}

/**
 * Persists the user's Android app theme preference and notifies mounted bridge/controls.
 */
export function writeNativeThemePreference(
    preference: NativeThemePreference,
    win?: WindowThemeLike | null,
): void {
    const normalized = parseNativeThemePreference(preference);
    try {
        win?.localStorage?.setItem(NATIVE_THEME_STORAGE_KEY, normalized);
    } catch {
        // Ignore storage errors in restricted contexts.
    }

    try {
        if (typeof Event === "function" && win?.dispatchEvent) {
            win.dispatchEvent(new Event(NATIVE_THEME_CHANGE_EVENT));
        }
    } catch {
        // Ignore event dispatch failures.
    }
}

/**
 * Reads the device's current `prefers-color-scheme: dark` preference.
 */
export function getSystemPrefersDark(win?: MatchMediaLike | null): boolean {
    if (!win?.matchMedia) {
        return false;
    }

    try {
        return Boolean(win.matchMedia("(prefers-color-scheme: dark)")?.matches);
    } catch {
        return false;
    }
}
