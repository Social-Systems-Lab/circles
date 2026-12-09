// Requires a disposable loopback MongoDB and is skipped by default:
// NODE_ENV=test DEFECT2_MONGO_TEST=1 \
// MONGODB_URI=mongodb://127.0.0.1:<port>/?directConnection=true \
// CIRCLES_MONGODB_DATABASE=circles_stage1a_test_defect2 \
// CIRCLES_JWT_SECRET=<test-secret> APP_DIR=<temp-dir> VDB_ENABLED=false \
// bun test src/app/circles/[handle]/events/actions.defect2.mongo.test.ts
import assert from "node:assert/strict";
// @ts-expect-error Bun provides its test APIs at runtime.
import { mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId } from "mongodb";
import { SignJWT } from "jose";

const enabled = process.env.DEFECT2_MONGO_TEST === "1";
const databaseName = process.env.CIRCLES_MONGODB_DATABASE ?? "";
const mongoUri = process.env.MONGODB_URI ?? "";
if (enabled) {
    assert.equal(process.env.NODE_ENV, "test");
    assert.match(mongoUri, /^mongodb:\/\/127\.0\.0\.1:\d+\//);
    assert.match(databaseName, /^circles_stage1a_test_defect2/i);
}

const deterministicPostId = (eventId: string, circleId: string) => {
    const key = createHash("sha256").update(`circles:event-noticeboard:${eventId}:${circleId}`).digest("hex");
    return new ObjectId(key.slice(0, 24)).toHexString();
};

test.skipIf(!enabled)("Defect 2 orphan announcement cleanup", async () => {
    const createdAppDir = !process.env.APP_DIR;
    const appDir = process.env.APP_DIR || mkdtempSync(join(tmpdir(), "defect2-mongo-identity-"));
    process.env.APP_DIR = appDir;
    process.env.VDB_ENABLED = "false";
    process.env.CIRCLES_JWT_SECRET ||= "defect2-mongo-regression-secret";

    const jar = new Map<string, string>();
    mock.module("server-only", () => ({}));
    mock.module("next/headers", () => ({
        cookies: async () => ({
            get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
            set: (name: string, value: string) => jar.set(name, value),
            delete: (name: string) => jar.delete(name),
        }),
        headers: async () => new Headers({ "x-real-ip": "127.0.0.1" }),
    }));
    mock.module("next/cache", () => ({
        revalidatePath() {},
        revalidateTag() {},
        unstable_cache: (callback: unknown) => callback,
    }));

    const { db, client } = await import("@/lib/data/db");
    const { createUserAccount, getAuthenticatedUserDid } = await import("@/lib/auth/auth");
    const { createEventAction, updateEventAction, deleteEventAction } = await import(
        "@/app/circles/[handle]/events/actions"
    );
    const { getDefaultAccessRules } = await import("@/lib/data/constants");
    const { COMMUNITY_GUIDELINE_RULE_IDS } = await import("@/lib/community-guidelines");
    const { ONBOARDING_STEPS } = await import("@/models/models");
    const { getFullPost } = await import("@/lib/data/feed");

    let restoreBacklinks: (() => Promise<unknown>) | undefined;
    try {
        await db.dropDatabase();
        const circles = db.collection("circles");
        const members = db.collection("members");
        const posts = db.collection("posts");
        const events = db.collection("events");
        const feeds = db.collection("feeds");

        if (!(await db.listCollections({ name: "events" }).hasNext())) {
            await db.createCollection("events");
        }

        const owner = await createUserAccount(
            "Defect 2 Owner",
            "defect2-owner",
            "user",
            "defect2-owner@example.invalid",
            "Defect2-Fixture0!only",
            { emailAlreadyVerified: true, sendVerificationEmail: false },
        );
        const memberDid = "did:fixture:defect2-member";
        const outsiderDid = "did:fixture:defect2-outsider";
        const agreement = Object.fromEntries(
            COMMUNITY_GUIDELINE_RULE_IDS.map((id) => [id, { accepted: true, acceptedAt: new Date() }]),
        );
        const profile = {
            circleType: "user",
            accountStatus: "active",
            description: "Synthetic defect 2 fixture",
            isVerified: true,
            isEmailVerified: true,
            isMember: true,
            communityGuidelinesAcceptance: agreement,
            completedOnboardingSteps: ONBOARDING_STEPS,
            picture: { url: "/images/default-user-picture.png" },
        };
        await circles.updateOne({ _id: new ObjectId(owner._id) }, { $set: profile });
        await circles.insertMany([
            { ...profile, did: memberDid, handle: "defect2-member", name: "Defect 2 Member" },
            { ...profile, did: outsiderDid, handle: "defect2-outsider", name: "Defect 2 Outsider" },
        ]);

        const builtInRules = getDefaultAccessRules();
        const createHost = async ({
            kind,
            visibility = "public",
            membersOnlyFeed = false,
        }: {
            kind: string;
            visibility?: "public" | "secret";
            membersOnlyFeed?: boolean;
        }) => {
            const _id = new ObjectId();
            const circleId = _id.toHexString();
            const handle = `defect2-${kind}`;
            await circles.insertOne({
                _id,
                circleType: "circle",
                name: `Defect 2 ${kind}`,
                handle,
                createdBy: owner.did,
                publishStatus: "published",
                visibility,
                enabledModules: ["home", "feed", "community", "events"],
                accessRules: membersOnlyFeed
                    ? { ...builtInRules, feed: { ...builtInRules.feed, view: ["members"] } }
                    : builtInRules,
            });
            await members.insertMany([
                { circleId, userDid: owner.did, userGroups: ["admins", "moderators", "members"] },
                { circleId, userDid: memberDid, userGroups: ["members"] },
            ]);
            const defaultFeedId = new ObjectId();
            const communityFeedId = new ObjectId();
            await feeds.insertMany([
                {
                    _id: defaultFeedId,
                    circleId,
                    handle: "default",
                    name: "default",
                    createdAt: new Date(),
                    userGroups: ["everyone"],
                },
                {
                    _id: communityFeedId,
                    circleId,
                    handle: "community",
                    name: "community",
                    createdAt: new Date(),
                    userGroups: ["everyone"],
                },
            ]);
            return {
                circleId,
                handle,
                defaultFeedId: defaultFeedId.toHexString(),
                communityFeedId: communityFeedId.toHexString(),
                kind,
            };
        };

        const primary = await createHost({ kind: "primary" });
        const second = await createHost({ kind: "second" });
        const privateHost = await createHost({ kind: "private", membersOnlyFeed: true });
        const secretHost = await createHost({ kind: "secret", visibility: "secret" });
        await db.collection("serverSettings").updateOne(
            {},
            {
                $set: {
                    defaultCircleId: primary.circleId,
                    did: "did:fixture:defect2-server",
                    name: "Defect 2 isolated rehearsal",
                },
            },
            { upsert: true },
        );

        const sign = (userDid: string) =>
            new SignJWT({ userDid })
                .setProtectedHeader({ alg: "HS256" })
                .setExpirationTime("2h")
                .sign(new TextEncoder().encode(process.env.CIRCLES_JWT_SECRET!));
        const ownerToken = await sign(owner.did!);
        const outsiderToken = await sign(outsiderDid);
        jar.set("token", ownerToken);
        assert.equal(await getAuthenticatedUserDid(), owner.did, "fixture owner is authenticated");

        const form = (title: string, share: boolean, hosts: any[], stage = "open") => {
            const value = new FormData();
            const startAt = new Date(Date.now() + 25 * 86400_000);
            const endAt = new Date(+startAt + 3600_000);
            for (const [key, item] of Object.entries({
                title,
                description: "Defect 2 isolated announcement content.",
                startAt: startAt.toISOString(),
                endAt: endAt.toISOString(),
                publishToNoticeboard: String(share),
                submitStage: stage,
                hostCircleIds: JSON.stringify(hosts.map((host) => host.circleId)),
                visibility: "public",
                isVirtual: "true",
                isHybrid: "false",
                virtualUrl: "https://example.invalid/defect2",
                allDay: "false",
            })) {
                value.set(key, item);
            }
            value.append("userGroups", "everyone");
            return value;
        };
        const announcements = (eventId: string) =>
            posts.find({ parentItemType: "event", parentItemId: eventId, postType: "post" }).toArray();
        const eventById = (eventId: string) => events.findOne({ _id: new ObjectId(eventId) });

        const rejectAllBacklinks = () =>
            db.command({
                collMod: "events",
                validator: { noticeboardPostId: { $exists: false } },
                validationAction: "error",
            });
        const rejectHostBacklink = (hostCircleId: string) =>
            db.command({
                collMod: "events",
                validator: { [`noticeboardPostIdsByCircleId.${hostCircleId}`]: { $exists: false } },
                validationAction: "error",
            });
        const allowBacklinks = () =>
            db.command({ collMod: "events", validator: {}, validationAction: "error" });
        restoreBacklinks = allowBacklinks;
        const withRejectedAll = async <T>(operation: () => Promise<T>): Promise<T> => {
            await rejectAllBacklinks();
            try {
                return await operation();
            } finally {
                await allowBacklinks();
            }
        };
        const withRejectedHost = async <T>(hostCircleId: string, operation: () => Promise<T>): Promise<T> => {
            await rejectHostBacklink(hostCircleId);
            try {
                return await operation();
            } finally {
                await allowBacklinks();
            }
        };
        const seedAnnouncement = async (eventId: string, host: any, title: string) => {
            const postId = deterministicPostId(eventId, host.circleId);
            await posts.insertOne({
                _id: new ObjectId(postId),
                feedId: host.defaultFeedId,
                postType: "post",
                internalPreviewType: "event",
                internalPreviewId: eventId,
                internalPreviewUrl: `/circles/${host.handle}/events/${eventId}`,
                parentItemType: "event",
                parentItemId: eventId,
                createdBy: owner.did,
                createdAt: new Date(),
                title,
                content: "Attend this event.",
                userGroups: ["admins", "moderators", "members"],
                reactions: {},
                comments: 0,
            });
            return postId;
        };
        type CreatedEvent = Awaited<ReturnType<typeof createEventAction>> & { eventId: string };
        const requireEventId = (created: Awaited<ReturnType<typeof createEventAction>>): CreatedEvent => {
            assert.ok(created.eventId, "event action returns an event id");
            return { ...created, eventId: created.eventId };
        };
        const createEventWithoutSharing = async (title: string, hosts: any[]) => {
            const created = await createEventAction(hosts[0].handle, form(title, false, hosts));
            assert.equal(created.success, true, `${title}: event saves without sharing`);
            assert.equal(created.noticeboardSyncFailed, undefined, `${title}: no Noticeboard write is attempted`);
            return requireEventId(created);
        };
        // Seeded because Defect 1 is intentionally outside this worktree: simulate the
        // Post-inserted / backlink-write-rejected state produced by the broken write order.
        const seedOrphanState = async (title: string, hosts: any[]) => {
            const created = await createEventWithoutSharing(title, hosts);
            for (const host of hosts) await seedAnnouncement(created.eventId, host, title);
            const rejected = await withRejectedAll(() =>
                updateEventAction(hosts[0].handle, created.eventId, form(title, true, hosts)),
            );
            assert.equal(rejected.success, true, `${title}: event update saves despite backlink rejection`);
            assert.equal(rejected.noticeboardSyncFailed, true, `${title}: backlink failure is reported`);
            assert.equal(
                (await announcements(created.eventId)).length,
                hosts.length,
                `${title}: one announcement exists per host`,
            );
            assert.equal((await eventById(created.eventId))!.noticeboardPostId, undefined, `${title}: no backlink persisted`);
            return created;
        };

        // 1. Unshare after a create-time backlink failure.
        const unshareEvent = await seedOrphanState("defect2 unshare", [primary]);
        assert.equal((await announcements(unshareEvent.eventId)).length, 1, "unshare fixture has one orphan");
        const unshare = await updateEventAction(
            primary.handle,
            unshareEvent.eventId,
            form("defect2 unshare", false, [primary]),
        );
        assert.equal(unshare.success, true, "unshare succeeds");
        assert.equal(unshare.noticeboardSyncFailed, undefined, "unshare reports clean synchronization");
        assert.equal((await announcements(unshareEvent.eventId)).length, 0, "unshare deletes the orphan announcement");
        assert.equal((await eventById(unshareEvent.eventId))!.noticeboardPostId, undefined, "unshare leaves no backlink");
        console.log("PASS unshare cleans an unmapped announcement");

        // 2. Host removal after a create-time backlink failure.
        const removeEvent = await seedOrphanState("defect2 host removal", [primary, second]);
        assert.equal((await announcements(removeEvent.eventId)).length, 2, "host removal fixture has two orphans");
        const removal = await updateEventAction(
            primary.handle,
            removeEvent.eventId,
            form("defect2 host removal", true, [primary]),
        );
        assert.equal(removal.success, true, "host removal succeeds");
        assert.equal(removal.noticeboardSyncFailed, undefined, "host removal reports clean synchronization");
        const remainingAfterRemoval = await announcements(removeEvent.eventId);
        assert.equal(remainingAfterRemoval.length, 1, "host removal deletes only the removed host announcement");
        assert.equal(remainingAfterRemoval[0].feedId, primary.defaultFeedId, "retained announcement is in the retained host feed");
        const removalEvent = (await eventById(removeEvent.eventId))!;
        assert.deepEqual(
            removalEvent.noticeboardPostIdsByCircleId,
            { [primary.circleId]: remainingAfterRemoval[0]._id.toHexString() },
            "host removal writes the retained host backlink only",
        );
        console.log("PASS host removal cleans the removed host announcement only");

        // 3. Draft conversion after a create-time backlink failure.
        const draftEvent = await seedOrphanState("defect2 draft", [primary]);
        const draft = await updateEventAction(
            primary.handle,
            draftEvent.eventId,
            form("defect2 draft", true, [primary], "draft"),
        );
        assert.equal(draft.success, true, "draft conversion succeeds");
        assert.equal((await announcements(draftEvent.eventId)).length, 0, "draft conversion deletes the orphan");
        assert.equal((await eventById(draftEvent.eventId))!.stage, "draft", "event stage is draft");
        console.log("PASS draft conversion cleans an unmapped announcement");

        // 4. Event deletion after a create-time backlink failure.
        const deleteEvent = await seedOrphanState("defect2 delete", [primary]);
        const deletion = await deleteEventAction(primary.handle, deleteEvent.eventId);
        assert.equal(deletion.success, true, "event deletion succeeds");
        assert.equal(await events.countDocuments({ _id: new ObjectId(deleteEvent.eventId) }), 0, "event is deleted");
        assert.equal(
            await posts.countDocuments({ parentItemId: deleteEvent.eventId }),
            0,
            "event deletion removes announcement and shadow Posts",
        );
        console.log("PASS event deletion cleans an unmapped announcement");

        // 5. Retry reuses the deterministic announcement and repairs backlinks.
        const retryEvent = await seedOrphanState("defect2 retry", [primary]);
        const retryBefore = (await announcements(retryEvent.eventId))[0];
        const retry = await updateEventAction(
            primary.handle,
            retryEvent.eventId,
            form("defect2 retry", true, [primary]),
        );
        assert.equal(retry.success, true, "retry succeeds");
        assert.equal(retry.noticeboardSyncFailed, undefined, "retry repairs backlinks");
        const retryAfter = await announcements(retryEvent.eventId);
        assert.equal(retryAfter.length, 1, "retry does not duplicate the announcement");
        assert.equal(retryAfter[0]._id.toHexString(), retryBefore._id.toHexString(), "retry reuses the same Post ID");
        assert.equal((await eventById(retryEvent.eventId))!.noticeboardPostId, retryBefore._id.toHexString(), "retry repairs the backlink");
        console.log("PASS retry reuses the announcement and repairs backlinks");

        // 6. Partial map: existing host map, new host Post created, backlink write rejected.
        const partialEvent = await createEventWithoutSharing("defect2 partial map", [primary]);
        const partialPrimaryPostId = await seedAnnouncement(partialEvent.eventId, primary, "defect2 partial map");
        await seedAnnouncement(partialEvent.eventId, second, "defect2 partial map");
        await events.updateOne(
            { _id: new ObjectId(partialEvent.eventId) },
            {
                $set: {
                    noticeboardPostIdsByCircleId: { [primary.circleId]: partialPrimaryPostId },
                    noticeboardPostId: partialPrimaryPostId,
                },
            },
        );
        assert.equal((await announcements(partialEvent.eventId)).length, 2, "partial-map fixture starts with two announcements");
        const partialInitialDoc = (await eventById(partialEvent.eventId))!;
        assert.deepEqual(
            Object.keys(partialInitialDoc.noticeboardPostIdsByCircleId),
            [primary.circleId],
            "partial-map fixture initially maps only the original host",
        );
        const rejectedAdd = await withRejectedHost(second.circleId, () =>
            updateEventAction(
                primary.handle,
                partialEvent.eventId,
                form("defect2 partial map", true, [primary, second]),
            ),
        );
        assert.equal(rejectedAdd.success, true, "adding a host saves the event");
        assert.equal(rejectedAdd.noticeboardSyncFailed, true, "adding a host reports the rejected backlink");
        assert.equal((await announcements(partialEvent.eventId)).length, 2, "adding a host leaves the new host Post unmapped");
        const partialEventDoc = (await eventById(partialEvent.eventId))!;
        assert.deepEqual(
            Object.keys(partialEventDoc.noticeboardPostIdsByCircleId),
            [primary.circleId],
            "partial map retains only the previously persisted host",
        );
        const removeSecond = await updateEventAction(
            primary.handle,
            partialEvent.eventId,
            form("defect2 partial map", true, [primary]),
        );
        assert.equal(removeSecond.success, true, "removing the partially mapped host succeeds");
        assert.equal(removeSecond.noticeboardSyncFailed, undefined, "removing the partially mapped host repairs backlinks");
        const partialRemaining = await announcements(partialEvent.eventId);
        assert.equal(partialRemaining.length, 1, "removing the partially mapped host deletes its orphan");
        assert.equal(partialRemaining[0].feedId, primary.defaultFeedId, "only the retained host announcement remains");
        console.log("PASS partial backlink failure is repaired by host removal");

        // 7. Partial Post creation failure during an update; corrupt Post remains untouched.
        const partialCreateEvent = requireEventId(
            await createEventAction(primary.handle, form("defect2 partial post", false, [primary])),
        );
        assert.equal(partialCreateEvent.success, true, "partial-post fixture saves without sharing");
        await seedAnnouncement(partialCreateEvent.eventId, primary, "defect2 partial post");
        const conflictingPostId = deterministicPostId(partialCreateEvent.eventId, second.circleId);
        await posts.insertOne({
            _id: new ObjectId(conflictingPostId),
            feedId: second.communityFeedId,
            postType: "post",
            internalPreviewType: "event",
            internalPreviewId: partialCreateEvent.eventId,
            internalPreviewUrl: `/circles/${second.handle}/events/${partialCreateEvent.eventId}`,
            parentItemType: "event",
            parentItemId: partialCreateEvent.eventId,
            createdBy: owner.did,
            createdAt: new Date(),
            title: "Conflicting Post",
            content: "This Post must never be deleted by Event cleanup.",
            userGroups: ["everyone"],
            reactions: {},
            comments: 0,
        });
        const partialCreate = await updateEventAction(
            primary.handle,
            partialCreateEvent.eventId,
            form("defect2 partial post", true, [primary, second]),
        );
        assert.equal(partialCreate.success, true, "partial Post creation saves the event");
        assert.equal(partialCreate.noticeboardSyncFailed, true, "partial Post creation reports synchronization failure");
        const partialPosts = await announcements(partialCreateEvent.eventId);
        assert.equal(partialPosts.length, 2, "valid announcement and conflicting Post both exist");
        assert.equal(
            partialPosts.filter((post) => post.feedId === primary.defaultFeedId).length,
            1,
            "only the first host received a valid announcement",
        );
        assert.ok(await posts.findOne({ _id: new ObjectId(conflictingPostId) }), "conflicting Post survives partial creation");
        const partialUnshare = await updateEventAction(
            primary.handle,
            partialCreateEvent.eventId,
            form("defect2 partial post", false, [primary, second]),
        );
        assert.equal(partialUnshare.success, true, "unshare after partial Post creation succeeds");
        const afterPartialUnshare = await announcements(partialCreateEvent.eventId);
        assert.equal(afterPartialUnshare.length, 1, "unshare deletes only the valid orphan");
        assert.equal(afterPartialUnshare[0]._id.toHexString(), conflictingPostId, "conflicting Post is the only survivor");
        assert.ok(await posts.findOne({ _id: new ObjectId(conflictingPostId) }), "conflicting Post survives cleanup");
        console.log("PASS partial Post creation is cleaned without deleting the conflicting Post");

        // 8. Unauthorized users cannot trigger cleanup.
        const authEvent = await seedOrphanState("defect2 authorization", [primary]);
        assert.equal((await announcements(authEvent.eventId)).length, 1, "authorization fixture has one orphan");
        jar.set("token", outsiderToken);
        const unauthorizedUnshare = await updateEventAction(
            primary.handle,
            authEvent.eventId,
            form("defect2 authorization", false, [primary]),
        );
        assert.equal(unauthorizedUnshare.success, false, "outsider cannot unshare the event");
        assert.equal((await announcements(authEvent.eventId)).length, 1, "outsider unshare leaves the orphan untouched");
        const unauthorizedDelete = await deleteEventAction(primary.handle, authEvent.eventId);
        assert.equal(unauthorizedDelete.success, false, "outsider cannot delete the event");
        assert.equal((await announcements(authEvent.eventId)).length, 1, "outsider delete leaves the orphan untouched");
        jar.set("token", ownerToken);
        console.log("PASS unauthorized users cannot trigger announcement cleanup");

        // 9. Private and Secret Circle visibility, then cleanup.
        for (const host of [privateHost, secretHost]) {
            const hostEvent = await seedOrphanState(`defect2 ${host.kind} visibility`, [host]);
            const hostPosts = await announcements(hostEvent.eventId);
            assert.equal(hostPosts.length, 1, `${host.kind}: one announcement exists`);
            const memberView = await getFullPost(hostPosts[0]._id.toHexString(), memberDid);
            const outsiderView = await getFullPost(hostPosts[0]._id.toHexString(), outsiderDid);
            assert.ok(memberView, `${host.kind}: member can read the announcement`);
            assert.equal(outsiderView, null, `${host.kind}: outsider cannot read the announcement`);
            const hostUnshare = await updateEventAction(
                host.handle,
                hostEvent.eventId,
                form(`defect2 ${host.kind} visibility`, false, [host]),
            );
            assert.equal(hostUnshare.success, true, `${host.kind}: unshare succeeds`);
            assert.equal((await announcements(hostEvent.eventId)).length, 0, `${host.kind}: unshare deletes the announcement`);
        }
        console.log("PASS private and Secret Circle visibility are preserved during cleanup");

        // 10. Unrelated Posts in non-host Circles and ordinary event-preview Posts remain untouched.
        const scopeEvent = await seedOrphanState("defect2 scope", [primary]);
        const scopeAnnouncementId = deterministicPostId(scopeEvent.eventId, primary.circleId);
        const unrelatedNonHostPostId = new ObjectId();
        await posts.insertOne({
            _id: unrelatedNonHostPostId,
            feedId: second.defaultFeedId,
            postType: "post",
            internalPreviewType: "event",
            internalPreviewId: scopeEvent.eventId,
            internalPreviewUrl: `/circles/${second.handle}/events/${scopeEvent.eventId}`,
            parentItemType: "event",
            parentItemId: scopeEvent.eventId,
            createdBy: owner.did,
            createdAt: new Date(),
            title: "Unrelated non-host Post",
            content: "Must remain untouched.",
            userGroups: ["everyone"],
            reactions: {},
            comments: 0,
        });
        const ordinaryPreviewPostId = new ObjectId();
        await posts.insertOne({
            _id: ordinaryPreviewPostId,
            feedId: primary.defaultFeedId,
            postType: "post",
            internalPreviewType: "event",
            internalPreviewId: scopeEvent.eventId,
            internalPreviewUrl: `/circles/${primary.handle}/events/${scopeEvent.eventId}`,
            createdBy: owner.did,
            createdAt: new Date(),
            title: "Ordinary event preview Post",
            content: "Must remain untouched.",
            userGroups: ["everyone"],
            reactions: {},
            comments: 0,
        });
        const scopeUnshare = await updateEventAction(
            primary.handle,
            scopeEvent.eventId,
            form("defect2 scope", false, [primary]),
        );
        assert.equal(scopeUnshare.success, true, "scope unshare succeeds");
        assert.equal(
            await posts.findOne({ _id: new ObjectId(scopeAnnouncementId) }),
            null,
            "the Event announcement is deleted",
        );
        assert.equal(
            (await announcements(scopeEvent.eventId)).length,
            1,
            "only the unrelated parented Post remains in the parent query",
        );
        assert.ok(await posts.findOne({ _id: unrelatedNonHostPostId }), "non-host Circle Post remains untouched");
        assert.ok(await posts.findOne({ _id: ordinaryPreviewPostId }), "ordinary event-preview Post remains untouched");
        console.log("PASS unrelated Posts remain untouched");

        console.log("RESULT PASS all Defect 2 MongoDB-backed scenarios passed");
    } finally {
        try {
            await restoreBacklinks?.();
        } catch {}
        await client.close();
        if (createdAppDir) rmSync(appDir, { recursive: true, force: true });
    }
});
