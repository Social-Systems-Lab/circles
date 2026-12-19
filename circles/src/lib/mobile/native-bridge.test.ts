import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveNativeDeepLinkPath, triggerNativeHaptic } from "./native-bridge";

describe("Native Capacitor bridge helpers", () => {
    it("accepts same-origin https deep links and kamooni:// URLs", () => {
        assert.equal(
            resolveNativeDeepLinkPath("https://kamooni.org/chat/abc123?tab=messages#latest"),
            "/chat/abc123?tab=messages#latest",
        );
        assert.equal(
            resolveNativeDeepLinkPath("https://staging.kamooni.org/circles/demo/home", "https://staging.kamooni.org"),
            "/circles/demo/home",
        );
        assert.equal(resolveNativeDeepLinkPath("kamooni://circles/demo/events/e1"), "/circles/demo/events/e1");
        assert.equal(resolveNativeDeepLinkPath("kamooni:///explore?q=water"), "/explore?q=water");
    });

    it("rejects external origins, protocol-relative URLs, non-http schemes, and control chars", () => {
        assert.equal(resolveNativeDeepLinkPath("https://evil.example/chat/1"), null);
        assert.equal(resolveNativeDeepLinkPath("//evil.example/chat/1"), null);
        assert.equal(resolveNativeDeepLinkPath("javascript:alert(1)"), null);
        assert.equal(resolveNativeDeepLinkPath("file:///etc/passwd"), null);
        assert.equal(resolveNativeDeepLinkPath("https://kamooni.org/chat/1\nfoo"), null);
        assert.equal(resolveNativeDeepLinkPath(""), null);
        assert.equal(resolveNativeDeepLinkPath(null), null);
    });

    it("safely no-ops triggerNativeHaptic outside native runtime", async () => {
        await assert.doesNotReject(async () => {
            await triggerNativeHaptic("light");
            await triggerNativeHaptic("selection");
        });
    });
});
