import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
// @ts-expect-error Bun provides the module-mocking API at runtime.
import { mock, test } from "bun:test";
import { features } from "@/lib/data/constants";

const circleId = "0123456789abcdef01234567";
const otherId = "0123456789abcdef01234568";
const circleName = "Fixture Circle";
const admin = "did:test:circle-admin";
const platformAdmin = "did:test:platform-admin";
let defaultId: string | ObjectId = otherId;
let viewer: string | undefined;
let safeToReopen = true;
const calls: string[] = [];

mock.module("@/lib/auth/auth", () => ({
    getAuthenticatedUserDid: async () => viewer,
    isAuthorized: async (actor: string, id: string, permission: unknown) =>
        actor === admin && id === circleId && permission === features.communities.delete,
}));
mock.module("@/lib/auth/superadmin", () => ({
    isSuperAdminDid: async (actor: string) => actor === platformAdmin,
}));
mock.module("@/lib/data/circle", () => ({
    getCircleById: async (id: string) => ({
        _id: id,
        name: circleName,
        handle: "fixture",
        circleType: "circle",
        enabledModules: [],
    }),
    getDefaultCircle: async () => ({ _id: defaultId }),
    deleteCircle: async () => {
        assert.fail("Scope must not include Circle deletion");
    },
}));
mock.module("@/lib/data/server-settings", () => ({ getServerSettings: async () => ({ defaultCircleId: defaultId }) }));
mock.module("@/lib/data/db", () => ({
    Feeds: {},
    Members: {},
    Posts: {},
    PrivateMediaCollection: {},
    RepositoryCategories: {},
    RepositoryDocuments: {},
    RepositoryQuotas: {},
}));
mock.module("@/lib/data/client-circle-dto", () => ({ buildClientCircleDto: (circle: unknown) => circle }));
mock.module("@/lib/data/repository-category-cleanup", () => ({
    clearRepositoryCategoriesForDeletion: async (id: string) => {
        calls.push("clear " + id);
        return false;
    },
}));
mock.module("@/lib/data/repository-quota", () => ({
    createRepositoryQuotaStore: () => ({
        resumeCircleUploads: async (id: string) => {
            calls.push("resume " + id);
            return safeToReopen;
        },
    }),
}));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));

const { manageRepositoryDeletionAction } = await import("./actions");

test("disabled Repository category cleanup and admission recovery require Circle deletion authority and confirmation", async () => {
    for (const actor of [undefined, "did:test:member"]) {
        viewer = actor;
        assert.equal((await manageRepositoryDeletionAction(circleId, circleName, "clear-categories")).success, false);
        assert.equal((await manageRepositoryDeletionAction(circleId, circleName, "resume-uploads")).success, false);
    }
    viewer = admin;
    assert.equal((await manageRepositoryDeletionAction(otherId, circleName, "resume-uploads")).success, false);
    assert.equal((await manageRepositoryDeletionAction(circleId, "Wrong name", "clear-categories")).success, false);
    assert.deepEqual(calls, []);
    assert.equal((await manageRepositoryDeletionAction(circleId, circleName, "clear-categories")).success, true);

    viewer = platformAdmin;
    safeToReopen = false;
    const blocked = await manageRepositoryDeletionAction(circleId, circleName, "resume-uploads");
    assert.equal(blocked.success, false);
    assert.match(blocked.message!, /uncertain/);
    safeToReopen = true;
    assert.equal((await manageRepositoryDeletionAction(circleId, circleName, "resume-uploads")).success, true);
    assert.deepEqual(calls, ["clear " + circleId, "resume " + circleId, "resume " + circleId]);
});

test("bulk Repository category cleanup protects the default Circle for delegated and platform administrators", async () => {
    const before = calls.length;
    try {
        for (const configuredId of [circleId.toUpperCase(), new ObjectId(circleId)]) {
            defaultId = configuredId;
            for (const actor of [admin, platformAdmin]) {
                viewer = actor;
                const result = await manageRepositoryDeletionAction(circleId, circleName, "clear-categories");
                assert.equal(result.success, false);
                assert.match(result.message!, /default Circle/);
            }
        }
        assert.equal(calls.length, before);
    } finally {
        defaultId = otherId;
    }
});
