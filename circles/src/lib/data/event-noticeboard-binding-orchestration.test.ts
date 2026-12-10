import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import {
    hasStoredEventNoticeboardReferences,
    resolveEventNoticeboardBindings,
    shouldOrchestrateEventNoticeboardUpdate,
} from "./event-noticeboard-binding-orchestration";
import { isEventNoticeboardBound } from "./noticeboard-source-binding-policy";

const eventId = new ObjectId();
const primary = new ObjectId();
const second = new ObjectId();
const stale = new ObjectId();
const extra = new ObjectId();
const ids = [primary, second, stale, extra];
const feeds = new Map(ids.map((id) => [id.toHexString(), { _id: new ObjectId(), handle: "default", circleId: id }]));
const extraCommunityFeed = { _id: new ObjectId(), handle: "community", circleId: extra };
const posts = new Map<string, any>();
const deterministicPostId = (forEventId: ObjectId, circleId: ObjectId) => {
    const key = createHash("sha256")
        .update(`circles:event-noticeboard:${forEventId.toHexString()}:${circleId.toHexString()}`)
        .digest("hex");
    return new ObjectId(key.slice(0, 24)).toHexString();
};
const add = (circleId: ObjectId, parent = true) => {
    const feed = feeds.get(circleId.toHexString())!;
    const post = {
        _id: new ObjectId(),
        feedId: feed._id,
        postType: "post",
        internalPreviewType: "event",
        internalPreviewId: eventId,
        ...(parent ? { parentItemType: "event", parentItemId: eventId } : {}),
    };
    posts.set(post._id.toHexString(), post);
    return post._id.toHexString();
};
const addPostFor = (
    forEventId: ObjectId,
    circleId: ObjectId,
    overrides: Record<string, unknown> = {},
): string => {
    const feed = feeds.get(circleId.toHexString())!;
    const postId = deterministicPostId(forEventId, circleId);
    const post = {
        _id: new ObjectId(postId),
        feedId: feed._id,
        postType: "post",
        internalPreviewType: "event",
        internalPreviewId: forEventId,
        parentItemType: "event",
        parentItemId: forEventId,
        ...overrides,
    };
    posts.set(postId, post);
    return postId;
};
const postA = add(primary);
const postB = add(second, false);
const postC = add(stale);
const deps = {
    findPostById: async (id: ObjectId) => posts.get(id.toHexString()) || null,
    findFeedById: async (id: ObjectId) => [...feeds.values()].find((feed) => feed._id.equals(id)) || null,
};
const resolve = (overrides: Record<string, unknown> = {}) =>
    resolveEventNoticeboardBindings({
        eventId,
        primaryCircleId: primary,
        existingHostCircleIds: [primary, second],
        requestedHostCircleIds: [primary, second],
        noticeboardPostId: postA,
        noticeboardPostIdsByCircleId: { [primary.toHexString()]: postA, [second.toHexString()]: postB },
        ...deps,
        ...overrides,
    });

async function main() {
    assert.equal(hasStoredEventNoticeboardReferences({}), false, "absent stored state remains absent");
    assert.equal(
        hasStoredEventNoticeboardReferences({ noticeboardPostId: postA }),
        true,
        "legacy primary is stored state",
    );
    assert.equal(
        hasStoredEventNoticeboardReferences({ noticeboardPostIdsByCircleId: { [primary.toHexString()]: postA } }),
        true,
        "non-empty map is stored state",
    );
    for (const noticeboardPostId of ["", "   ", [], {}]) {
        assert.equal(
            hasStoredEventNoticeboardReferences({ noticeboardPostId, noticeboardPostIdsByCircleId: {} }),
            true,
            "every present primary value counts as stored state",
        );
    }
    for (const noticeboardPostIdsByCircleId of ["", "   ", [], 0, false, new Date(), new Map()]) {
        assert.equal(
            hasStoredEventNoticeboardReferences({ noticeboardPostIdsByCircleId }),
            true,
            "every malformed present map value counts as stored state",
        );
    }
    assert.equal(
        hasStoredEventNoticeboardReferences({ noticeboardPostIdsByCircleId: { malformed: "value" } }),
        true,
        "non-empty malformed map counts as stored state",
    );
    assert.equal(
        hasStoredEventNoticeboardReferences({ noticeboardPostIdsByCircleId: Object.create(null) }),
        false,
        "empty null-prototype plain map remains absent",
    );
    class FakeMap {}
    for (const noticeboardPostIdsByCircleId of [
        new Date(),
        new Map(),
        new Set(),
        new Number(0),
        new String(""),
        new Boolean(false),
        new FakeMap(),
        [],
    ]) {
        assert.equal(
            await resolve({ noticeboardPostIdsByCircleId }),
            null,
            `${noticeboardPostIdsByCircleId.constructor.name} map shape rejects`,
        );
    }
    for (const [publicationRequested, hasStoredNoticeboardState, expected] of [
        [false, false, false],
        [true, false, true],
        [false, true, true],
        [true, true, true],
    ] as const) {
        assert.equal(
            shouldOrchestrateEventNoticeboardUpdate({ publicationRequested, hasStoredNoticeboardState }),
            expected,
            `production branch decision: requested=${publicationRequested}, stored=${hasStoredNoticeboardState}`,
        );
    }
    for (const [noticeboardPostId, noticeboardPostIdsByCircleId, expected] of [
        [undefined, undefined, false],
        [null, null, false],
        [undefined, {}, false],
        [postA, {}, true],
        [undefined, { [primary.toHexString()]: postA }, true],
        [postA, { [primary.toHexString()]: postA }, true],
    ] as const) {
        assert.equal(
            hasStoredEventNoticeboardReferences({ noticeboardPostId, noticeboardPostIdsByCircleId }),
            expected,
            "stored-state derivation uses production semantics",
        );
    }
    assert.ok(await resolve(), "valid multi-host current");
    assert.ok(
        await resolve({
            existingHostCircleIds: [primary],
            requestedHostCircleIds: [primary],
            noticeboardPostIdsByCircleId: { [primary.toHexString()]: postA },
        }),
        "valid single-host current",
    );
    assert.ok(
        await resolve({
            existingHostCircleIds: [primary],
            requestedHostCircleIds: [primary],
            noticeboardPostIdsByCircleId: undefined,
        }),
        "legacy primary-only",
    );
    const emptyMapPrimaryOnly = await resolve({
        existingHostCircleIds: [primary],
        requestedHostCircleIds: [primary],
        noticeboardPostIdsByCircleId: {},
    });
    assert.ok(emptyMapPrimaryOnly, "explicit empty map is primary-only legacy state");
    assert.deepEqual(Object.keys(emptyMapPrimaryOnly.entriesByCircleId), [primary.toHexString()]);
    assert.equal(emptyMapPrimaryOnly.entriesByCircleId[primary.toHexString()].postId, postA);
    assert.equal(emptyMapPrimaryOnly.entriesByCircleId[primary.toHexString()].classification, "current");
    const emptyNullPrototypeMap = Object.create(null) as Record<string, string>;
    assert.ok(
        await resolve({
            existingHostCircleIds: [primary],
            requestedHostCircleIds: [primary],
            noticeboardPostIdsByCircleId: emptyNullPrototypeMap,
        }),
        "empty null-prototype map retains primary-only compatibility",
    );
    const populatedNullPrototypeMap = Object.create(null) as Record<string, string>;
    populatedNullPrototypeMap[primary.toHexString()] = postA;
    assert.ok(
        await resolve({
            existingHostCircleIds: [primary],
            requestedHostCircleIds: [primary],
            noticeboardPostIdsByCircleId: populatedNullPrototypeMap,
        }),
        "populated null-prototype map undergoes normal binding validation",
    );
    const uppercase = await resolve({
        existingHostCircleIds: [primary.toHexString().toUpperCase()],
        requestedHostCircleIds: [primary.toHexString().toUpperCase()],
        noticeboardPostId: postA.toUpperCase(),
        noticeboardPostIdsByCircleId: { [primary.toHexString().toUpperCase()]: postA.toUpperCase() },
    });
    assert.ok(uppercase, "uppercase-equivalent IDs normalize successfully");
    assert.deepEqual(Object.keys(uppercase.entriesByCircleId), [primary.toHexString()]);
    assert.equal(uppercase.entriesByCircleId[primary.toHexString()].postId, postA);
    assert.equal(await resolve({ noticeboardPostId: undefined }), null, "map-only primary rejects");
    assert.equal(await resolve({ noticeboardPostId: new ObjectId().toHexString() }), null, "primary/map disagreement");
    assert.equal(await resolve({ noticeboardPostId: "", noticeboardPostIdsByCircleId: {} }), null, "empty primary rejects");
    assert.equal(
        await resolve({ noticeboardPostId: "   ", noticeboardPostIdsByCircleId: {} }),
        null,
        "whitespace primary rejects",
    );
    assert.equal(await resolve({ noticeboardPostId: "bad" }), null, "malformed primary Post ID");
    assert.equal(await resolve({ noticeboardPostIdsByCircleId: { bad: postA } }), null, "malformed key");
    assert.equal(
        await resolve({ noticeboardPostIdsByCircleId: { [primary.toHexString()]: "bad" } }),
        null,
        "malformed value",
    );
    assert.equal(
        await resolve({
            noticeboardPostIdsByCircleId: {
                [primary.toHexString()]: postA,
                [primary.toHexString().toUpperCase()]: postA,
            },
        }),
        null,
        "duplicate canonical keys",
    );
    assert.equal(
        await resolve({
            noticeboardPostIdsByCircleId: { [primary.toHexString()]: postA, [second.toHexString()]: postA },
        }),
        null,
        "duplicate Post IDs",
    );
    assert.equal(
        await resolve({ noticeboardPostIdsByCircleId: { [primary.toHexString()]: new ObjectId().toHexString() } }),
        null,
        "missing Post",
    );
    const staleContext = await resolve({
        noticeboardPostIdsByCircleId: {
            [primary.toHexString()]: postA,
            [second.toHexString()]: postB,
            [stale.toHexString()]: postC,
        },
    });
    assert.equal(staleContext?.entriesByCircleId[stale.toHexString()].classification, "stale");
    const corrupt = posts.get(postC)!;
    corrupt.internalPreviewId = new ObjectId();
    assert.equal(
        await resolve({
            noticeboardPostIdsByCircleId: { [primary.toHexString()]: postA, [stale.toHexString()]: postC },
        }),
        null,
        "invalid stale rejects",
    );
    corrupt.internalPreviewId = eventId;
    const wrongFeed = feeds.get(second.toHexString())!;
    wrongFeed.circleId = primary;
    assert.equal(await resolve(), null, "one invalid of many / wrong Feed Circle");
    wrongFeed.circleId = second;
    const savedFeed = feeds.get(primary.toHexString())!;
    feeds.delete(primary.toHexString());
    assert.equal(
        await resolve({
            existingHostCircleIds: [primary],
            requestedHostCircleIds: [primary],
            noticeboardPostIdsByCircleId: { [primary.toHexString()]: postA },
        }),
        null,
        "missing Feed",
    );
    feeds.set(primary.toHexString(), savedFeed);

    // Defect 2: deterministic discovery of unmapped announcements.
    const discoveryEventId = new ObjectId();
    const bindingModule = (await import("./event-noticeboard-binding-orchestration")) as any;
    assert.equal(typeof bindingModule.buildEventNoticeboardPostId, "function", "shared deterministic ID helper is exported");
    assert.equal(
        bindingModule.buildEventNoticeboardPostId(discoveryEventId, primary),
        deterministicPostId(discoveryEventId, primary),
        "shared helper matches the production deterministic ID",
    );
    assert.equal(
        bindingModule.buildEventNoticeboardPostId(
            discoveryEventId.toHexString().toUpperCase(),
            primary.toHexString().toUpperCase(),
        ),
        deterministicPostId(discoveryEventId, primary),
        "shared helper canonicalizes case",
    );
    assert.equal(bindingModule.buildEventNoticeboardPostId("not-an-id", primary), null, "shared helper rejects invalid IDs");

    const discoveredPrimaryPost = addPostFor(discoveryEventId, primary);
    const discoveredSecondPost = addPostFor(discoveryEventId, second);
    const discovered = await resolve({
        eventId: discoveryEventId,
        noticeboardPostId: undefined,
        noticeboardPostIdsByCircleId: undefined,
        existingHostCircleIds: [primary, second],
        requestedHostCircleIds: [primary, second],
    });
    assert.ok(discovered, "deterministic discovery resolves without stored backlinks");
    assert.deepEqual(
        Object.keys(discovered.entriesByCircleId).sort(),
        [primary.toHexString(), second.toHexString()].sort(),
        "both current host announcements are discovered",
    );
    assert.equal(discovered.entriesByCircleId[primary.toHexString()].postId, discoveredPrimaryPost);
    assert.equal(discovered.entriesByCircleId[second.toHexString()].postId, discoveredSecondPost);
    assert.equal(discovered.entriesByCircleId[primary.toHexString()].classification, "current");

    const noParentEventId = new ObjectId();
    const noParentPostId = addPostFor(noParentEventId, extra, {
        parentItemType: undefined,
        parentItemId: undefined,
    });
    assert.equal(
        isEventNoticeboardBound({
            storedNoticeboardPostId: noParentPostId,
            post: posts.get(noParentPostId),
            feed: feeds.get(extra.toHexString())!,
            expectedEventId: noParentEventId,
            expectedCircleId: extra,
        }),
        true,
        "binding policy alone retains legacy missing-parent compatibility",
    );
    const noParent = await resolve({
        eventId: noParentEventId,
        noticeboardPostId: undefined,
        noticeboardPostIdsByCircleId: undefined,
        existingHostCircleIds: [extra],
        requestedHostCircleIds: [extra],
    });
    assert.ok(noParent, "missing-parent candidate does not break resolution");
    assert.deepEqual(Object.keys(noParent.entriesByCircleId), [], "discovery requires explicit parent fields");

    const nonHostEventId = new ObjectId();
    addPostFor(nonHostEventId, stale);
    const nonHost = await resolve({
        eventId: nonHostEventId,
        noticeboardPostId: undefined,
        noticeboardPostIdsByCircleId: undefined,
        existingHostCircleIds: [primary],
        requestedHostCircleIds: [primary],
    });
    assert.ok(nonHost, "non-host deterministic candidate does not break resolution");
    assert.deepEqual(Object.keys(nonHost.entriesByCircleId), [], "discovery never considers non-host Circles");

    const legacyEventId = new ObjectId();
    const legacyPostId = new ObjectId().toHexString();
    posts.set(legacyPostId, {
        _id: new ObjectId(legacyPostId),
        feedId: feeds.get(primary.toHexString())!._id,
        postType: "post",
        internalPreviewType: "event",
        internalPreviewId: legacyEventId,
        parentItemType: "event",
        parentItemId: legacyEventId,
    });
    const legacy = await resolve({
        eventId: legacyEventId,
        noticeboardPostId: undefined,
        noticeboardPostIdsByCircleId: undefined,
        existingHostCircleIds: [primary],
        requestedHostCircleIds: [primary],
    });
    assert.ok(legacy, "legacy random-ID announcement does not break resolution");
    assert.deepEqual(Object.keys(legacy.entriesByCircleId), [], "discovery does not broaden to legacy random-ID Posts");

    const wrongFeedEventId = new ObjectId();
    addPostFor(wrongFeedEventId, extra, { feedId: extraCommunityFeed._id });
    const wrongFeedResolution = await resolve({
        eventId: wrongFeedEventId,
        noticeboardPostId: undefined,
        noticeboardPostIdsByCircleId: undefined,
        existingHostCircleIds: [extra],
        requestedHostCircleIds: [extra],
        findFeedById: async (id: ObjectId) =>
            [...feeds.values(), extraCommunityFeed].find((feed) => feed._id.equals(id)) || null,
    });
    assert.ok(wrongFeedResolution, "wrong-feed candidate does not break resolution");
    assert.deepEqual(Object.keys(wrongFeedResolution.entriesByCircleId), [], "discovery requires the host default feed");

    assert.equal(
        shouldOrchestrateEventNoticeboardUpdate({
            publicationRequested: false,
            hasStoredNoticeboardState: false,
            hasUnlinkedAnnouncement: true,
        }),
        true,
        "unshare enters cleanup when an unlinked announcement exists",
    );
    assert.equal(
        shouldOrchestrateEventNoticeboardUpdate({
            publicationRequested: false,
            hasStoredNoticeboardState: false,
            hasUnlinkedAnnouncement: false,
        }),
        false,
        "unshare without stored state or an unlinked announcement keeps the plain path",
    );
    assert.equal(
        typeof bindingModule.hasEventNoticeboardAnnouncement,
        "function",
        "unshare existence helper is exported",
    );
    assert.equal(
        await bindingModule.hasEventNoticeboardAnnouncement({
            eventId: discoveryEventId,
            primaryCircleId: primary,
            hostCircleIds: [primary, second],
            findPostById: async (id: ObjectId) => posts.get(id.toHexString()) ?? null,
        }),
        true,
        "unshare existence helper finds a deterministic announcement",
    );
    assert.equal(
        await bindingModule.hasEventNoticeboardAnnouncement({
            eventId: legacyEventId,
            primaryCircleId: primary,
            hostCircleIds: [primary],
            findPostById: async (id: ObjectId) => posts.get(id.toHexString()) ?? null,
        }),
        false,
        "unshare existence helper does not treat random-ID Posts as announcements",
    );

    // Stale backlink recovery: only deterministic missing IDs are forgettable.
    const staleSecondEventId = new ObjectId();
    const staleSecondValidPrimary = addPostFor(staleSecondEventId, primary);
    const staleSecondMissing = deterministicPostId(staleSecondEventId, second);
    const staleSecond = await resolve({
        eventId: staleSecondEventId,
        noticeboardPostId: staleSecondValidPrimary,
        noticeboardPostIdsByCircleId: {
            [primary.toHexString()]: staleSecondValidPrimary,
            [second.toHexString()]: staleSecondMissing,
        },
        existingHostCircleIds: [primary, second],
        requestedHostCircleIds: [primary, second],
    });
    assert.ok(staleSecond, "a deterministic missing secondary backlink does not block the Event");
    assert.deepEqual(Object.keys(staleSecond.entriesByCircleId), [primary.toHexString()]);
    assert.equal(staleSecond.entriesByCircleId[primary.toHexString()].postId, staleSecondValidPrimary);

    const stalePrimaryEventId = new ObjectId();
    const stalePrimaryValidSecond = addPostFor(stalePrimaryEventId, second);
    const stalePrimaryMissing = deterministicPostId(stalePrimaryEventId, primary);
    const stalePrimary = await resolve({
        eventId: stalePrimaryEventId,
        noticeboardPostId: stalePrimaryMissing,
        noticeboardPostIdsByCircleId: {
            [primary.toHexString()]: stalePrimaryMissing,
            [second.toHexString()]: stalePrimaryValidSecond,
        },
        existingHostCircleIds: [primary, second],
        requestedHostCircleIds: [primary, second],
    });
    assert.ok(stalePrimary, "a deterministic missing primary backlink does not block the Event");
    assert.deepEqual(Object.keys(stalePrimary.entriesByCircleId), [second.toHexString()]);
    assert.equal(stalePrimary.entriesByCircleId[second.toHexString()].postId, stalePrimaryValidSecond);

    const allStaleEventId = new ObjectId();
    const allStalePrimary = deterministicPostId(allStaleEventId, primary);
    const allStaleSecond = deterministicPostId(allStaleEventId, second);
    const allStale = await resolve({
        eventId: allStaleEventId,
        noticeboardPostId: allStalePrimary,
        noticeboardPostIdsByCircleId: {
            [primary.toHexString()]: allStalePrimary,
            [second.toHexString()]: allStaleSecond,
        },
        existingHostCircleIds: [primary, second],
        requestedHostCircleIds: [primary, second],
    });
    assert.ok(allStale, "all deterministic missing backlinks do not block the Event");
    assert.deepEqual(Object.keys(allStale.entriesByCircleId), []);

    const randomMissingEventId = new ObjectId();
    const randomMissingPrimary = new ObjectId().toHexString();
    const randomMissingValidSecond = addPostFor(randomMissingEventId, second);
    assert.equal(
        await resolve({
            eventId: randomMissingEventId,
            noticeboardPostId: randomMissingPrimary,
            noticeboardPostIdsByCircleId: {
                [primary.toHexString()]: randomMissingPrimary,
                [second.toHexString()]: randomMissingValidSecond,
            },
            existingHostCircleIds: [primary, second],
            requestedHostCircleIds: [primary, second],
        }),
        null,
        "a missing random/legacy backlink remains fail-closed",
    );

    console.log("event noticeboard binding orchestration tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
