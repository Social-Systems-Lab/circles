import assert from "node:assert/strict";
// @ts-expect-error Bun provides module mocking at runtime; this repository does not install Bun type declarations.
import { test } from "bun:test";
import { ObjectId } from "mongodb";
import { postSchema } from "@/models/models";
import { isCanonicalInternalPreviewRoute } from "./internal-preview-route";
import { buildEventInternalPreviewUrl, buildEventNoticeboardPostData } from "./event-noticeboard-post-policy";

test("event announcement preview URL satisfies the canonical Noticeboard contract", () => {
    const circleHandle = "release-primary";
    const eventId = new ObjectId().toHexString();
    const feedId = new ObjectId().toHexString();

    // The producer used by event Noticeboard announcements must emit the canonical
    // relative route. The client adds ?source=noticeboard when the link is used.
    const url = buildEventInternalPreviewUrl(circleHandle, eventId);
    assert.equal(isCanonicalInternalPreviewRoute(url), true, `event preview URL is canonical: ${url}`);
    assert.equal(url, `/circles/${circleHandle}/events/${eventId}`, "event preview URL has no origin or query");

    const postData = buildEventNoticeboardPostData({
        event: {
            _id: eventId,
            title: "Event title",
            description: "Event description",
            createdBy: "did:fixture:event-owner",
        },
        feedId,
        internalPreviewUrl: url,
    });
    assert.ok(postData, "event Noticeboard post data is built");

    const parsed = postSchema.safeParse({ ...postData, createdAt: new Date(), editedAt: undefined });
    assert.equal(
        parsed.success,
        true,
        parsed.success ? undefined : `event Noticeboard post must satisfy postSchema: ${parsed.error.issues[0]?.message}`,
    );

    // The previous absolute+query form must remain rejected; the fix belongs in the
    // producer, not in the canonical validation rule.
    assert.equal(
        isCanonicalInternalPreviewRoute(
            `https://kamooni.org/circles/${circleHandle}/events/${eventId}?source=noticeboard`,
        ),
        false,
        "absolute/query event preview URLs stay rejected",
    );
});
