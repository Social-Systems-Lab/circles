import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    getSystemPrefersDark,
    NATIVE_THEME_CHANGE_EVENT,
    NATIVE_THEME_STORAGE_KEY,
    parseNativeThemePreference,
    readNativeThemePreference,
    resolveNativeTheme,
    writeNativeThemePreference,
} from "./native-theme";

describe("Native Android app theme helpers", () => {
    it("parses valid preferences and defaults invalid values to system", () => {
        assert.equal(parseNativeThemePreference("system"), "system");
        assert.equal(parseNativeThemePreference("light"), "light");
        assert.equal(parseNativeThemePreference("dark"), "dark");
        assert.equal(parseNativeThemePreference("auto"), "system");
        assert.equal(parseNativeThemePreference(""), "system");
        assert.equal(parseNativeThemePreference(null), "system");
        assert.equal(parseNativeThemePreference(undefined), "system");
    });

    it("resolves effective theme from preference and system setting", () => {
        assert.equal(resolveNativeTheme("system", false), "light");
        assert.equal(resolveNativeTheme("system", true), "dark");
        assert.equal(resolveNativeTheme("light", true), "light");
        assert.equal(resolveNativeTheme("light", false), "light");
        assert.equal(resolveNativeTheme("dark", false), "dark");
        assert.equal(resolveNativeTheme("dark", true), "dark");
    });

    it("reads, writes, dispatches change event, and tolerates storage errors", () => {
        const store = new Map<string, string>();
        let dispatchedEventType: string | null = null;

        const fakeWin = {
            localStorage: {
                getItem: (key: string) => store.get(key) ?? null,
                setItem: (key: string, value: string) => {
                    store.set(key, value);
                },
            },
            dispatchEvent: (event: Event) => {
                dispatchedEventType = event.type;
                return true;
            },
        };

        assert.equal(readNativeThemePreference(fakeWin.localStorage), "system");

        writeNativeThemePreference("dark", fakeWin);
        assert.equal(store.get(NATIVE_THEME_STORAGE_KEY), "dark");
        assert.equal(dispatchedEventType, NATIVE_THEME_CHANGE_EVENT);
        assert.equal(readNativeThemePreference(fakeWin.localStorage), "dark");

        const throwingStorage = {
            getItem: () => {
                throw new Error("denied");
            },
            setItem: () => {
                throw new Error("denied");
            },
        };
        assert.equal(readNativeThemePreference(throwingStorage), "system");
        assert.doesNotThrow(() => writeNativeThemePreference("light", { localStorage: throwingStorage }));
    });

    it("detects system dark mode preference safely", () => {
        assert.equal(
            getSystemPrefersDark({ matchMedia: (q) => ({ matches: q === "(prefers-color-scheme: dark)" }) }),
            true,
        );
        assert.equal(getSystemPrefersDark({ matchMedia: () => ({ matches: false }) }), false);
        assert.equal(getSystemPrefersDark(null), false);
    });
});
