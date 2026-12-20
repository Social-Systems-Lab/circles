import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isNativePushPromptRouteAllowed, requestNativePushOptIn, shouldShowNativePushPrompt } from "./native-push";
import type { CapacitorBridgeWindow } from "./native-bridge";

function createFakePushWindow(behavior: {
    receive?: "granted" | "denied";
    emitEvent?: "registration" | "registrationError" | "none";
    token?: string;
}) {
    const listeners = new Map<string, (event: any) => void>();
    const removed: string[] = [];

    const win: CapacitorBridgeWindow = {
        Capacitor: {
            isNativePlatform: () => true,
            Plugins: {
                PushNotifications: {
                    checkPermissions: async () => ({ receive: behavior.receive ?? "prompt" }),
                    requestPermissions: async () => ({ receive: behavior.receive ?? "granted" }),
                    register: async () => {
                        if (behavior.emitEvent === "registration") {
                            setImmediate(() => listeners.get("registration")?.({ value: behavior.token }));
                        } else if (behavior.emitEvent === "registrationError") {
                            setImmediate(() => listeners.get("registrationError")?.({ error: "no_gms" }));
                        }
                    },
                    addListener: async (eventName, fn) => {
                        listeners.set(eventName, fn);
                        return {
                            remove: () => {
                                removed.push(eventName);
                                listeners.delete(eventName);
                            },
                        };
                    },
                },
            },
        },
    };

    return { win, removed };
}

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

describe("requestNativePushOptIn registration handling", () => {
    it("waits for registration token and saves it with the server before reporting success", async () => {
        const { win, removed } = createFakePushWindow({
            receive: "granted",
            emitEvent: "registration",
            token: "fcm_token_abcdef_1234567890",
        });

        let savedBody: any = null;
        const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            savedBody = JSON.parse(String(init?.body));
            return new Response(JSON.stringify({ subscriptionId: "sub-1" }), { status: 200 });
        }) as typeof fetch;

        const result = await requestNativePushOptIn({ windowObj: win, fetchImpl: mockFetch, timeoutMs: 250 });
        assert.deepEqual(result, { ok: true, permission: "granted" });
        assert.equal(savedBody?.token, "fcm_token_abcdef_1234567890");
        assert.deepEqual(removed.sort(), ["registration", "registrationError"]);
    });

    it("surfaces registrationError instead of falsely claiming success", async () => {
        const { win, removed } = createFakePushWindow({
            receive: "granted",
            emitEvent: "registrationError",
        });

        let calledFetch = false;
        const mockFetch = (async () => {
            calledFetch = true;
            return new Response("{}", { status: 200 });
        }) as typeof fetch;

        const result = await requestNativePushOptIn({ windowObj: win, fetchImpl: mockFetch, timeoutMs: 250 });
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.reason, "error");
        }
        assert.equal(calledFetch, false);
        assert.deepEqual(removed.sort(), ["registration", "registrationError"]);
    });
});
