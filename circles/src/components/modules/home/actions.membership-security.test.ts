import assert from "node:assert/strict";
import sharp from "sharp";
import * as constants from "@/lib/data/constants";
// @ts-expect-error Bun provides its test and mock APIs at runtime.
import { beforeEach, mock, test } from "bun:test";

const state = {
    circle: undefined as any,
    added: [] as string[],
    requested: [] as string[],
    lifecycleChecks: [] as string[],
    membershipRequests: new Map<string, any>(),
    updatedRequests: [] as Array<{ requestId: string; status: "approved" | "rejected" }>,
    operations: [] as string[],
    updates: [] as Array<Record<string, unknown>>,
    authorizedCircleIds: [] as string[],
    canEdit: true,
    circleReads: [] as string[],
    uploads: [] as string[],
    cleanupOwners: [] as string[],
    revalidationOwners: [] as string[],
    revalidatedPaths: [] as string[],
};

mock.module("@/lib/auth/jwt", () => ({ verifyUserToken: async () => ({ userDid: "did:viewer" }) }));
mock.module("@/lib/auth/cookie", () => ({ readAuthToken: () => "token" }));
mock.module("next/headers", () => ({ cookies: async () => ({}) }));
mock.module("@/lib/data/member", () => ({
    addMember: async (_did: string, circleId: string) => {
        state.added.push(circleId);
        state.operations.push("add-member");
    },
    countAdmins: async () => 1,
    getMember: async () => null,
    removeMember: async () => true,
}));
mock.module("@/lib/data/membership-requests", () => ({
    createPendingMembershipRequest: async (_did: string, circleId: string) => void state.requested.push(circleId),
    deletePendingMembershipRequest: async () => true,
    getAllMembershipRequests: async () => ({ pendingRequests: [], rejectedRequests: [] }),
    getMembershipRequest: async (requestId: string) => state.membershipRequests.get(requestId),
    updatePendingMembershipRequestStatus: async (requestId: string, status: "approved" | "rejected") => {
        state.updatedRequests.push({ requestId, status });
        state.operations.push(`mark-${status}`);
        return state.membershipRequests.get(requestId);
    },
}));
mock.module("@/lib/data/circle", () => ({
    getCircleById: async (id: string) => {
        state.circleReads.push(id);
        return state.circle;
    },
    getCirclePath: async (owner: { _id: string; handle: string }) => {
        state.revalidationOwners.push(owner._id);
        return `/circles/${owner.handle}/`;
    },
    updateCircle: async (update: Record<string, unknown>) => void state.updates.push(update),
    getCircleByDid: async () => undefined,
    getDiscoverableCirclesByIds: async () => [],
}));
mock.module("@/lib/data/circle-detach", () => ({
    DETACH_ADMIN_CHANGE_BLOCK_MESSAGE: "blocked",
    getPendingDetachCircleRequest: async () => null,
}));
mock.module("@/lib/auth/auth", () => ({
    getAuthenticatedUserDid: async () => "did:viewer",
    getMemberAccessLevel: async () => 0,
    getAuthorizedMembers: async () => [],
    isAuthorized: async (_did: string, id: string) => {
        state.authorizedCircleIds.push(id);
        return state.canEdit;
    },
}));
mock.module("@/lib/data/constants", () => ({
    ...constants,
    features: {
        general: { manage_membership_requests: {} },
        settings: { edit_about: {} },
    },
}));
mock.module("@/lib/data/circle-media-storage", () => ({
    cleanupCircleOwnedMedia: async () => undefined,
    collectReplacedCircleMedia: () => [],
    persistCircleThenCleanupMedia: async (persist: () => Promise<unknown>, _urls: string[], ownerId: string) => {
        await persist();
        state.cleanupOwners.push(ownerId);
        return { status: "success" };
    },
    saveCircleOwnedFile: async ({ ownerCircle, file }: { ownerCircle: { _id: string }; file: File }) => {
        assert.equal(file.name, "picture.png");
        assert.equal(file.type, "image/png");
        const metadata = await sharp(Buffer.from(await file.arrayBuffer())).metadata();
        assert.equal(metadata.format, "png");
        assert.equal(metadata.width, 2);
        state.uploads.push(ownerCircle._id);
        return { url: `/storage/${ownerCircle._id}/picture.png` };
    },
}));
mock.module("next/cache", () => ({
    revalidatePath: (path: string) => void state.revalidatedPaths.push(path),
}));
mock.module("@/lib/data/user", () => ({
    getUser: async (did: string) => ({ did }),
    getUserById: async () => state.circle,
    getUserPrivate: async (did: string) => ({ did }),
    addBookmark: async () => undefined,
    removeBookmark: async () => undefined,
    pinCircle: async () => undefined,
    unpinCircle: async () => undefined,
}));
mock.module("@/lib/data/notifications", () => ({
    notifyNewMember: async () => undefined,
    sendNotifications: async () => undefined,
}));
mock.module("@/lib/data/chat", () => ({ findOrCreateDMRoom: async () => undefined }));
mock.module("@/lib/data/relationships", () => ({
    getDmEligibility: async () => undefined,
    getProfileRelationshipState: async () => undefined,
    listToolboxConnectionsForUserDid: async () => [],
}));
mock.module("@/lib/data/db", () => ({ UserRelationships: {} }));
mock.module("@/lib/profile-completion", () => ({
    canParticipate: () => true,
    getParticipationRequiredMessage: () => "",
}));
mock.module("@/lib/data/circle-lifecycle-policy", () => ({
    assertCircleWritesAllowed: async (circleId: string) => void state.lifecycleChecks.push(circleId),
}));
mock.module("@/lib/data/client-user-dto", () => ({
    toAuthenticatedClientUser: (value: unknown) => value,
    toBookmarkStateDto: (value: unknown) => value,
    toPinStateDto: (value: unknown) => value,
}));
const { followCircle, updateCircleField, updateUser } = await import("./actions");
const { approveMembershipRequestAction, rejectMembershipRequestAction } = await import(
    "../membership-requests/actions"
);

const circleA = { _id: "circle-a", handle: "circle-a", circleType: "circle" } as any;
const circleB = { _id: "circle-b", handle: "circle-b", circleType: "circle" } as any;

const membershipRequest = (id: string, circleId: string, status: "pending" | "approved" | "rejected" = "pending") => ({
    _id: id,
    userDid: `did:${id}`,
    circleId,
    status,
    requestedAt: new Date(),
});

beforeEach(() => {
    state.circle = undefined;
    state.added = [];
    state.requested = [];
    state.lifecycleChecks = [];
    state.membershipRequests.clear();
    state.updatedRequests = [];
    state.operations = [];
    state.updates = [];
    state.authorizedCircleIds = [];
    state.canEdit = true;
    state.circleReads = [];
    state.uploads = [];
    state.cleanupOwners = [];
    state.revalidationOwners = [];
    state.revalidatedPaths = [];
});

test("inline personal-profile name updates reject empty, whitespace, and too-short values before persistence", async () => {
    state.circle = {
        _id: "personal-profile-id",
        circleType: "user",
        did: "did:viewer",
        handle: "profile-handle",
        name: "Existing Name",
    };

    for (const name of ["", "   ", "A", "N".repeat(101)]) {
        const formData = new FormData();
        formData.append("name", name);
        const result = await updateCircleField("personal-profile-id", formData);

        assert.equal(result.success, false);
        assert.equal(result.message, "Enter your name (2–100 characters).");
        assert.deepEqual(state.updates, []);
    }
});

test("inline personal-profile name updates save a normalized name without changing handle or DID", async () => {
    state.circle = {
        _id: "personal-profile-id",
        circleType: "user",
        did: "did:viewer",
        handle: "profile-handle",
        name: "Existing Name",
    };
    const formData = new FormData();
    formData.append("name", "  Jordan Member  ");

    const result = await updateCircleField("personal-profile-id", formData);

    assert.equal(result.success, true);
    assert.equal(state.updates.length, 1);
    assert.equal(state.updates[0].name, "Jordan Member");
    assert.equal(state.updates[0].handle, undefined);
    assert.equal(Object.hasOwn(state.updates[0], "did"), false);
});

test("inline editor keeps non-personal circle name behavior unchanged", async () => {
    state.circle = { _id: "circle-id", circleType: "circle", did: "did:circle-owner", handle: "community" };
    const formData = new FormData();
    formData.append("name", "");

    const result = await updateCircleField("circle-id", formData);

    assert.equal(result.success, true);
    assert.equal(state.updates[0]?.name, "");
});

const picture = () => new File(
    [Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMQUHBoAGEGGAMAHvIDwZw5hGcAAAAASUVORK5CYII=", "base64")],
    "fixture.png",
    { type: "image/png" },
);

test("inline editors reject uneditable fields before any write-side operations", async () => {
    state.circle = { _id: "editor-circle", circleType: "circle", handle: "community" };
    for (const field of ["_id", "circleId", "did", "isAdmin", "visibility", "metadata.note", "picture.url"]) {
        const form = new FormData();
        form.set("picture", picture());
        form.set(field, "fixture");
        assert.equal((await updateCircleField(state.circle._id, form)).success, false, field);
    }

    const mixed = new FormData();
    mixed.set("picture", picture());
    mixed.set("description", picture());
    assert.equal((await updateCircleField(state.circle._id, mixed)).success, false);

    const duplicate = new FormData();
    duplicate.set("picture", picture());
    duplicate.append("name", "One name");
    duplicate.append("name", "Another name");
    assert.equal((await updateCircleField(state.circle._id, duplicate)).success, false);
    const invalidPicture = new FormData();
    invalidPicture.set("picture", "not a file");
    assert.equal((await updateCircleField(state.circle._id, invalidPicture)).success, false);

    assert.deepEqual(state.uploads, []);
    assert.deepEqual(state.updates, []);
    assert.deepEqual(state.cleanupOwners, []);
    assert.deepEqual(state.revalidationOwners, []);
});

test("rejected pictures leave both write actions without storage, persistence, cleanup, or revalidation", async () => {
    state.circle = { _id: "profile", circleType: "user", did: "did:viewer", handle: "profile" };
    const valid = await picture().arrayBuffer();
    const wide = await sharp({ create: { width: 4_097, height: 1, channels: 3, background: "black" } })
        .png()
        .toBuffer();
    const raster = { create: { width: 32, height: 24, channels: 3 as const, background: "white" } };
    const jpeg = await sharp(raster).jpeg().toBuffer();
    const gif = await sharp(raster).gif().toBuffer();
    for (const file of [
        new File(["<svg xmlns='http://www.w3.org/2000/svg'/>"], "fixture.svg", { type: "image/svg+xml" }),
        new File(["<p>fixture</p>"], "fixture.png", { type: "image/png" }),
        new File([valid.slice(0, 38)], "truncated.png", { type: "image/png" }),
        new File([valid.slice(0, -12)], "missing-iend.png", { type: "image/png" }),
        new File([new Uint8Array(jpeg.subarray(0, -2))], "missing-eoi.jpg", { type: "image/jpeg" }),
        new File([new Uint8Array(gif.subarray(0, -1))], "missing-trailer.gif", { type: "image/gif" }),
        new File([valid], "mismatched.jpg", { type: "image/jpeg" }),
        new File([new Uint8Array(10 * 1024 * 1024 + 1)], "oversize.png", { type: "image/png" }),
        new File([new Uint8Array(wide)], "wide.png", { type: "image/png" }),
    ]) {
        const form = new FormData();
        form.set("name", "Valid display name");
        form.set("picture", file);
        assert.equal((await updateCircleField("profile", form)).success, false, file.name);
        assert.equal(await updateUser("profile", form), undefined, file.name);
    }
    assert.deepEqual(state.uploads, []);
    assert.deepEqual(state.updates, []);
    assert.deepEqual(state.cleanupOwners, []);
    assert.deepEqual(state.revalidationOwners, []);
    assert.deepEqual(state.revalidatedPaths, []);
});

test("delegated circle and project edits use the resolved target throughout", async () => {
    const form = new FormData();
    form.set("picture", picture());
    form.set("description", "Updated description");
    form.set("mission", "Updated mission");

    for (const circleType of ["circle", "project"]) {
        state.circle = { _id: circleType, circleType, did: "did:owner", handle: circleType };
        const result = await updateCircleField(circleType.toUpperCase(), form);
        assert.equal(result.success, true);
        assert.equal(result.circle?._id, circleType);
    }

    const authorized = ["circle", "project"];
    assert.deepEqual(state.authorizedCircleIds, authorized);
    assert.deepEqual(state.uploads, authorized);
    assert.deepEqual(state.cleanupOwners, authorized);
    assert.deepEqual(state.revalidationOwners, authorized);
    assert.deepEqual(state.circleReads, ["CIRCLE", "circle", "PROJECT", "project"]);
    assert.deepEqual(
        state.updates,
        authorized.map((_id) => ({
            _id,
            description: "Updated description",
            mission: "Updated mission",
            picture: { url: `/storage/${_id}/picture.png` },
        })),
    );
});

test("permission denial and personal-profile ownership denial prevent all writes", async () => {
    const form = new FormData();
    form.set("picture", picture());
    state.canEdit = false;
    state.circle = { _id: "project", circleType: "project" };
    const denied = await updateCircleField("project", form);
    assert.equal(denied.success, false);
    state.circle = undefined;
    assert.deepEqual(await updateCircleField("missing", form), denied);

    state.canEdit = true;
    state.circle = { _id: "profile", circleType: "user", did: "did:someone-else" };
    assert.equal((await updateCircleField("profile", form)).success, false);
    assert.equal(await updateUser("profile", form), undefined);

    assert.deepEqual(state.uploads, []);
    assert.deepEqual(state.updates, []);
    assert.deepEqual(state.cleanupOwners, []);
    assert.deepEqual(state.revalidationOwners, []);
});

test("the sibling profile action accepts safe edits to the owned profile only", async () => {
    state.circle = { _id: "profile", circleType: "user", did: "did:viewer", handle: "profile" };
    const form = new FormData();
    form.set("name", "  Updated Name  ");
    form.set("picture", picture());

    for (const field of ["isAdmin", "did", "metadata", "_id"]) {
        form.set(field, "fixture");
        assert.equal(await updateUser("PROFILE", form), undefined, field);
        form.delete(field);
    }
    state.circle.circleType = "circle";
    assert.equal(await updateUser("PROFILE", form), undefined);
    assert.deepEqual(state.updates, []);
    assert.deepEqual(state.uploads, []);
    assert.deepEqual(state.cleanupOwners, []);
    assert.deepEqual(state.revalidationOwners, []);

    state.circle.circleType = "user";
    assert.deepEqual(await updateUser("PROFILE", form), { did: "did:viewer" });
    assert.deepEqual(state.updates, [
        {
            _id: "profile",
            name: "Updated Name",
            picture: { url: "/storage/profile/picture.png" },
        },
    ]);
    assert.deepEqual(state.uploads, ["profile"]);
    assert.deepEqual(state.cleanupOwners, ["profile"]);
    assert.deepEqual(state.revalidationOwners, ["profile"]);
});

test("a LiveKit participant identifier is never a follow target", async () => {
    const result = await followCircle({ _id: "local-meeting-123", circleType: "user" } as any);
    assert.equal(result.success, false);
    assert.deepEqual(state.requested, []);
    assert.deepEqual(state.added, []);
    assert.deepEqual(state.lifecycleChecks, []);
});

test("Secret Circles reject the ordinary follow flow without creating a request", async () => {
    state.circle = { _id: "secret-circle", circleType: "circle", visibility: "secret", isPublic: false };

    const result = await followCircle({ _id: "secret-circle", circleType: "circle" } as any);

    assert.deepEqual(result, { success: false, message: "Circle not found" });
    assert.deepEqual(state.requested, []);
    assert.deepEqual(state.added, []);
    assert.deepEqual(state.lifecycleChecks, []);
});

test("public Circles retain direct membership behavior", async () => {
    state.circle = { _id: "public-circle", circleType: "circle", visibility: "public", isPublic: true };

    const result = await followCircle({ _id: "public-circle", circleType: "circle" } as any);

    assert.equal(result.success, true);
    assert.equal(result.pending, false);
    assert.deepEqual(state.added, ["public-circle"]);
    assert.deepEqual(state.requested, []);
    assert.deepEqual(state.lifecycleChecks, ["public-circle"]);
});

test("ordinary approval-based Circles retain pending-request behavior", async () => {
    state.circle = { _id: "private-circle", circleType: "circle", visibility: "public", isPublic: false };

    const result = await followCircle({ _id: "private-circle", circleType: "circle" } as any);

    assert.equal(result.success, true);
    assert.equal(result.pending, true);
    assert.deepEqual(state.requested, ["private-circle"]);
    assert.deepEqual(state.added, []);
    assert.deepEqual(state.lifecycleChecks, ["private-circle"]);
});

test("a request for Circle A cannot be approved through Circle B", async () => {
    state.membershipRequests.set("request-a", membershipRequest("request-a", "circle-a"));

    assert.equal((await approveMembershipRequestAction("request-a", circleB)).success, false);
    assert.deepEqual(state.added, []);
    assert.deepEqual(state.updatedRequests, []);
});

test("a non-pending request cannot create membership", async () => {
    state.membershipRequests.set("request-a", membershipRequest("request-a", "circle-a", "approved"));

    assert.equal((await approveMembershipRequestAction("request-a", circleA)).success, false);
    assert.deepEqual(state.added, []);
    assert.deepEqual(state.updatedRequests, []);
});

test("a valid pending request is added before it is marked approved", async () => {
    state.membershipRequests.set("request-a", membershipRequest("request-a", "circle-a"));

    assert.equal((await approveMembershipRequestAction("request-a", circleA)).success, true);
    assert.deepEqual(state.added, ["circle-a"]);
    assert.deepEqual(state.updatedRequests, [{ requestId: "request-a", status: "approved" }]);
    assert.deepEqual(state.operations, ["add-member", "mark-approved"]);
});

test("rejection cannot operate on a request from another Circle", async () => {
    state.membershipRequests.set("request-a", membershipRequest("request-a", "circle-a"));

    assert.equal((await rejectMembershipRequestAction("request-a", circleB)).success, false);
    assert.deepEqual(state.updatedRequests, []);
});

test("repeated rejection of a stale request is safe", async () => {
    state.membershipRequests.set("request-a", membershipRequest("request-a", "circle-a", "rejected"));

    assert.equal((await rejectMembershipRequestAction("request-a", circleA)).success, false);
    assert.deepEqual(state.updatedRequests, []);
});

test("a valid pending request can still be rejected", async () => {
    state.membershipRequests.set("request-a", membershipRequest("request-a", "circle-a"));

    assert.equal((await rejectMembershipRequestAction("request-a", circleA)).success, true);
    assert.deepEqual(state.updatedRequests, [{ requestId: "request-a", status: "rejected" }]);
    assert.deepEqual(state.added, []);
});
