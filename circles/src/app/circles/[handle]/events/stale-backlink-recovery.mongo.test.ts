// Requires a disposable loopback MongoDB and is skipped by default:
// NODE_ENV=test STALE_BACKLINK_MONGO_TEST=1 \
// MONGODB_URI=mongodb://127.0.0.1:<port>/?directConnection=true \
// CIRCLES_MONGODB_DATABASE=circles_stage1a_test_stale_backlink \
// CIRCLES_JWT_SECRET=<test-secret> APP_DIR=<temp-dir> VDB_ENABLED=false \
// bun test src/app/circles/[handle]/events/stale-backlink-recovery.mongo.test.ts
import assert from "node:assert/strict";
// @ts-expect-error Bun provides its test APIs at runtime.
import { mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId } from "mongodb";
import { SignJWT } from "jose";

const enabled = process.env.STALE_BACKLINK_MONGO_TEST === "1";
const databaseName = process.env.CIRCLES_MONGODB_DATABASE ?? "";
const mongoUri = process.env.MONGODB_URI ?? "";
if (enabled) {
    assert.equal(process.env.NODE_ENV, "test");
    assert.match(mongoUri, /^mongodb:\/\/127\.0\.0\.1:\d+\//);
    assert.match(databaseName, /^circles_stage1a_test_stale_backlink/i);
}

test.skipIf(!enabled)("stale Event backlink recovery", async () => {
    const createdAppDir = !process.env.APP_DIR;
    const appDir = process.env.APP_DIR || mkdtempSync(join(tmpdir(), "stale-backlink-identity-"));
    process.env.APP_DIR = appDir;
    process.env.VDB_ENABLED = "false";
    process.env.CIRCLES_JWT_SECRET ||= "stale-backlink-regression-secret";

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
        if (!(await db.listCollections({ name: "events" }).hasNext())) await db.createCollection("events");

        const owner = await createUserAccount(
            "Stale Backlink Owner",
            "stale-owner",
            "user",
            "stale-owner@example.invalid",
            "StaleFixture0!only",
            { emailAlreadyVerified: true, sendVerificationEmail: false },
        );
        const memberDid = "did:fixture:stale-member";
        const outsiderDid = "did:fixture:stale-outsider";
        const agreement = Object.fromEntries(
            COMMUNITY_GUIDELINE_RULE_IDS.map((id) => [id, { accepted: true, acceptedAt: new Date() }]),
        );
        const profile = {
            circleType: "user",
            accountStatus: "active",
            description: "Synthetic stale backlink fixture",
            isVerified: true,
            isEmailVerified: true,
            isMember: true,
            communityGuidelinesAcceptance: agreement,
            completedOnboardingSteps: ONBOARDING_STEPS,
            picture: { url: "/images/default-user-picture.png" },
        };
        await circles.updateOne({ _id: new ObjectId(owner._id) }, { $set: profile });
        await circles.insertMany([
            { ...profile, did: memberDid, handle: "stale-member", name: "Stale Member" },
            { ...profile, did: outsiderDid, handle: "stale-outsider", name: "Stale Outsider" },
        ]);

        const builtInRules = getDefaultAccessRules();
        const createHost = async ({
            kind,
            visibility = "public" as "public" | "secret",
            membersOnlyFeed = false,
        }: {
            kind: string;
            visibility?: "public" | "secret";
            membersOnlyFeed?: boolean;
        }) => {
            const _id = new ObjectId();
            const circleId = _id.toHexString();
            const handle = `stale-${kind}`;
            await circles.insertOne({
                _id,
                circleType: "circle",
                name: `Stale ${kind}`,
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
            return { circleId, handle, defaultFeedId: defaultFeedId.toHexString(), communityFeedId: communityFeedId.toHexString(), kind };
        };
        const primary = await createHost({ kind: "primary" });
        const second = await createHost({ kind: "second" });
        const privateHost = await createHost({ kind: "private", membersOnlyFeed: true });
        const secretHost = await createHost({ kind: "secret", visibility: "secret" });
        await db.collection("serverSettings").updateOne(
            {},
            { $set: { defaultCircleId: primary.circleId, did: "did:fixture:stale-server", name: "Stale verification" } },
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
        assert.equal(await getAuthenticatedUserDid(), owner.did, "fixture owner authenticated");

        const form = (title: string, share: boolean, hosts: any[], stage = "open") => {
            const value = new FormData();
            const startAt = new Date(Date.now() + 25 * 86400_000);
            const endAt = new Date(+startAt + 3600_000);
            for (const [key, item] of Object.entries({
                title,
                description: "Stale backlink fixture content.",
                startAt: startAt.toISOString(),
                endAt: endAt.toISOString(),
                publishToNoticeboard: String(share),
                submitStage: stage,
                hostCircleIds: JSON.stringify(hosts.map((host) => host.circleId)),
                visibility: "public",
                isVirtual: "true",
                isHybrid: "false",
                virtualUrl: "https://example.invalid/stale",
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
        const requireBacklink = () =>
            db.command({
                collMod: "events",
                validator: { noticeboardPostId: { $exists: true } },
                validationAction: "error",
            });
        const allowBacklinks = () =>
            db.command({ collMod: "events", validator: {}, validationAction: "error" });
        restoreBacklinks = allowBacklinks;

        type CreatedEvent = Awaited<ReturnType<typeof createEventAction>> & { eventId: string };
        const requireEventId = (created: Awaited<ReturnType<typeof createEventAction>>): CreatedEvent => {
            assert.ok(created.eventId, "event action returns an event id");
            return { ...created, eventId: created.eventId };
        };
        const createStaleEvent = async (title: string, hosts: any[]) => {
            const created = requireEventId(await createEventAction(hosts[0].handle, form(title, true, hosts)));
            assert.equal(created.success, true, `${title}: publish succeeds`);
            assert.equal(created.noticeboardSyncFailed, undefined, `${title}: backlinks succeed`);
            assert.equal((await announcements(created.eventId)).length, hosts.length, `${title}: announcements exist`);
            const before = (await eventById(created.eventId))!;
            assert.equal(Object.keys(before.noticeboardPostIdsByCircleId).length, hosts.length, `${title}: backlinks exist`);
            await requireBacklink();
            let failed;
            try {
                failed = await updateEventAction(hosts[0].handle, created.eventId, form(title, false, hosts));
            } finally {
                await allowBacklinks();
            }
            assert.equal(failed.success, false, `${title}: backlink clear failure is reported`);
            assert.equal((await announcements(created.eventId)).length, 0, `${title}: cleanup deleted the announcements`);
            const after = (await eventById(created.eventId))!;
            assert.equal(
                Object.keys(after.noticeboardPostIdsByCircleId).length,
                hosts.length,
                `${title}: stale backlinks remain after the failed clear`,
            );
            return requireEventId(created);
        };

        // 3. Exact stale-backlink reproduction. Before the recovery implementation this
        // edit returned Noticeboard unavailable; after recovery it must succeed.
        const editStale = await createStaleEvent("stale edit", [primary, second]);
        const recoveredEdit = await updateEventAction(
            primary.handle,
            editStale.eventId,
            form("stale edit recovered", false, [primary, second]),
        );
        assert.equal(recoveredEdit.success, true, "editing recovers after the write failure is removed");
        assert.equal((await eventById(editStale.eventId))!.noticeboardPostId, undefined, "recovery clears the stale primary backlink");
        assert.equal(
            (await eventById(editStale.eventId))!.noticeboardPostIdsByCircleId,
            undefined,
            "recovery clears the stale map",
        );
        assert.equal((await announcements(editStale.eventId)).length, 0, "recovery deletes no Posts");
        console.log("PASS subsequent editing recovers");

        // 5. Unshare, draft conversion and deletion recover too.
        const unshareStale = await createStaleEvent("stale unshare", [primary, second]);
        const recoveredUnshare = await updateEventAction(
            primary.handle,
            unshareStale.eventId,
            form("stale unshare recovered", false, [primary, second]),
        );
        assert.equal(recoveredUnshare.success, true, "unshare recovers");
        assert.equal((await eventById(unshareStale.eventId))!.noticeboardPostId, undefined, "unshare recovers the primary backlink");

        const draftStale = await createStaleEvent("stale draft", [primary, second]);
        const recoveredDraft = await updateEventAction(
            primary.handle,
            draftStale.eventId,
            form("stale draft recovered", true, [primary, second], "draft"),
        );
        assert.equal(recoveredDraft.success, true, "draft conversion recovers");
        assert.equal((await eventById(draftStale.eventId))!.stage, "draft", "draft stage is saved");
        assert.equal((await eventById(draftStale.eventId))!.noticeboardPostId, undefined, "draft clears stale backlinks");

        const deleteStale = await createStaleEvent("stale delete", [primary, second]);
        const recoveredDelete = await deleteEventAction(primary.handle, deleteStale.eventId);
        assert.equal(recoveredDelete.success, true, "deletion recovers");
        assert.equal(await events.countDocuments({ _id: new ObjectId(deleteStale.eventId) }), 0, "stale event is deleted");
        console.log("PASS unsharing, draft conversion and deletion recover");

        // 6. Random/legacy missing references remain fail-closed.
        const legacy = requireEventId(await createEventAction(primary.handle, form("legacy stale", true, [primary])));
        assert.equal(legacy.success, true, "legacy fixture publishes");
        const legacyPosts = await announcements(legacy.eventId);
        assert.equal(legacyPosts.length, 1, "legacy fixture has an announcement");
        await posts.deleteOne({ _id: legacyPosts[0]._id });
        const randomMissing = new ObjectId().toHexString();
        await events.updateOne(
            { _id: new ObjectId(legacy.eventId) },
            { $set: { noticeboardPostId: randomMissing, noticeboardPostIdsByCircleId: { [primary.circleId]: randomMissing } } },
        );
        const legacyBlocked = await updateEventAction(
            primary.handle,
            legacy.eventId,
            form("legacy stale", false, [primary]),
        );
        assert.equal(legacyBlocked.success, false, "random/legacy missing backlink stays fail-closed");
        assert.match(legacyBlocked.message || "", /Noticeboard unavailable/, "legacy reference reports Noticeboard unavailable");

        // 6. Unrelated Posts remain untouched during recovery.
        const unrelatedStale = await createStaleEvent("stale unrelated", [primary, second]);
        const unrelatedId = new ObjectId();
        await posts.insertOne({
            _id: unrelatedId,
            feedId: second.defaultFeedId,
            postType: "post",
            parentItemType: "event",
            parentItemId: unrelatedStale.eventId,
            internalPreviewType: "event",
            internalPreviewId: unrelatedStale.eventId,
            createdBy: owner.did,
            createdAt: new Date(),
            title: "Unrelated",
            content: "Must remain untouched.",
            userGroups: ["everyone"],
            reactions: {},
            comments: 0,
        });
        const unrelatedRecovery = await updateEventAction(
            primary.handle,
            unrelatedStale.eventId,
            form("stale unrelated recovered", false, [primary, second]),
        );
        assert.equal(unrelatedRecovery.success, true, "unrelated fixture recovers");
        assert.ok(await posts.findOne({ _id: unrelatedId }), "unrelated Post remains untouched");

        // 6. Private and Secret Circle visibility remains enforced during recovery.
        for (const host of [privateHost, secretHost]) {
            const staleHost = requireEventId(await createEventAction(host.handle, form(`stale ${host.kind}`, true, [host])));
            assert.equal(staleHost.success, true, `${host.kind}: publish succeeds`);
            const hostPosts = await announcements(staleHost.eventId);
            assert.equal(hostPosts.length, 1, `${host.kind}: announcement exists`);
            assert.ok(await getFullPost(hostPosts[0]._id.toHexString(), memberDid), `${host.kind}: member can read`);
            assert.equal(await getFullPost(hostPosts[0]._id.toHexString(), outsiderDid), null, `${host.kind}: outsider denied`);
            await requireBacklink();
            let failed;
            try {
                failed = await updateEventAction(host.handle, staleHost.eventId, form(`stale ${host.kind}`, false, [host]));
            } finally {
                await allowBacklinks();
            }
            assert.equal(failed.success, false, `${host.kind}: stale clear failure is reported`);
            const recovered = await updateEventAction(
                host.handle,
                staleHost.eventId,
                form(`stale ${host.kind} recovered`, false, [host]),
            );
            assert.equal(recovered.success, true, `${host.kind}: recovery succeeds`);
            assert.equal((await eventById(staleHost.eventId))!.noticeboardPostId, undefined, `${host.kind}: recovery clears backlinks`);
        }
        console.log("PASS legacy references, unrelated Posts and private/Secret content remain protected");

        // 6. Authorization is still required for recovery.
        const authStale = await createStaleEvent("stale authorization", [primary, second]);
        jar.set("token", outsiderToken);
        const unauthorizedRecovery = await updateEventAction(
            primary.handle,
            authStale.eventId,
            form("stale authorization", false, [primary, second]),
        );
        assert.equal(unauthorizedRecovery.success, false, "outsider cannot recover the stale event");
        jar.set("token", ownerToken);
        const authorizedRecovery = await updateEventAction(
            primary.handle,
            authStale.eventId,
            form("stale authorization recovered", false, [primary, second]),
        );
        assert.equal(authorizedRecovery.success, true, "authorized owner can recover the stale event");
        console.log("PASS authorization is preserved during recovery");

        console.log("RESULT PASS stale backlink recovery scenarios passed");
    } finally {
        try {
            await restoreBacklinks?.();
        } catch {}
        await client.close();
        if (createdAppDir) rmSync(appDir, { recursive: true, force: true });
    }
});
