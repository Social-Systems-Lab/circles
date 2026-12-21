import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { base64ImageToFile, normalizeSharedContent } from "./native-share";

describe("Native Android share helpers", () => {
    it("normalizes shared title, text, and embedded URLs from WhatsApp/Chrome", () => {
        const fromChrome = normalizeSharedContent({
            title: "Kamooni Article",
            text: "Check this out https://www.example.org/post?id=1",
        });
        assert.equal(fromChrome.title, "Kamooni Article");
        assert.equal(fromChrome.url, "https://www.example.org/post?id=1");
        assert.equal(fromChrome.body, "Check this out https://www.example.org/post?id=1");
        assert.equal(fromChrome.hasContent, true);

        const urlOnly = normalizeSharedContent({ url: "https://www.kamooni.org/explore" });
        assert.equal(urlOnly.title, "Shared from kamooni.org");
        assert.equal(urlOnly.body, "https://www.kamooni.org/explore");
        assert.equal(urlOnly.hasContent, true);

        const empty = normalizeSharedContent({ title: "   ", text: "\u0000" });
        assert.equal(empty.hasContent, false);
    });

    it("appends explicit URL to body when not already included in text", () => {
        const res = normalizeSharedContent({
            title: "Interesting link",
            text: "Worth reading",
            url: "https://example.com/article",
        });
        assert.equal(res.body, "Worth reading\nhttps://example.com/article");
        assert.equal(res.url, "https://example.com/article");
    });

    it("converts valid base64 images to File and rejects invalid MIME types or empty data", () => {
        const tinyPngBase64 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const file = base64ImageToFile({
            name: "photo.png",
            mimeType: "image/png",
            base64: tinyPngBase64,
        });
        assert.ok(file instanceof File);
        assert.equal(file?.name, "photo.png");
        assert.equal(file?.type, "image/png");
        assert.ok((file?.size ?? 0) > 0);

        const normalizedJpg = base64ImageToFile({
            name: "shot.jpg",
            mimeType: "image/jpg",
            base64: tinyPngBase64,
        });
        assert.equal(normalizedJpg?.type, "image/jpeg");

        assert.equal(
            base64ImageToFile({ name: "bad.svg", mimeType: "image/svg+xml", base64: tinyPngBase64 }),
            null,
        );
        assert.equal(base64ImageToFile({ name: "empty.png", mimeType: "image/png", base64: "" }), null);
        assert.equal(base64ImageToFile(null), null);
    });
});
