import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isNativePushPromptRouteAllowed, shouldShowNativePushPrompt } from "./native-push";

describe("Native Android push opt-in prompt rules", () => {
    it("excludes auth and onboarding routes from the notification prompt", () => {
        assert.equal(isNativePushPromptRouteAllowed("/foryou"), true);
        assert.equal(isNativePushPromptRouteAllowed("/explore"), true);
        assert.equal(isNativePushPromptRouteAllowed("/circles/demo"), true);
        assert.equal(isNativePushPromptRouteAllowed("/login"), false);
        assert.equal(isNativePushPromptRouteAllowed("/signup"), false);
        assert.equal(isNativePushPromptRouteAllowed("/onboarding"), false);
        assert.equal(isNativePushPromptRouteAllowed("/verify-email/abc"), false);
        assert.equal(isNativePushPromptRouteAllowed("/forgot-password"), false);
        assert.equal(isNativePushPromptRouteAllowed("/reset-password"), false);
        assert.equal(isNativePushPromptRouteAllowed(null), false);
    });

    it("shows prompt only inside native Android app after login when FCM is enabled and undecided", () => {
        const base = {
            isNativeApp: true,
            isAuthenticated: true,
            fcmEnabled: true,
            permissionState: "prompt" as const,
            isDismissed: false,
            pathname: "/foryou",
        };

        assert.equal(shouldShowNativePushPrompt(base), true);
        assert.equal(shouldShowNativePushPrompt({ ...base, permissionState: "prompt-with-rationale" }), true);
        assert.equal(shouldShowNativePushPrompt({ ...base, isNativeApp: false }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, isAuthenticated: false }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, fcmEnabled: false }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, permissionState: "granted" }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, permissionState: "denied" }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, permissionState: "unsupported" }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, isDismissed: true }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, pathname: "/login" }), false);
        assert.equal(shouldShowNativePushPrompt({ ...base, pathname: "/onboarding" }), false);
    });
});
