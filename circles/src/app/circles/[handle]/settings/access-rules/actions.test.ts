import assert from "node:assert/strict";
// @ts-expect-error Bun provides its test APIs at runtime.
import { mock, test } from "bun:test";
import type { Circle } from "@/models/models";
import { features } from "@/lib/data/constants";
import { getRepositoryAccess } from "@/lib/data/repository-access";

const id = "0123456789abcdef01234567";
const admin = "did:admin";
const editor = "did:editor";
const circle: Circle = {
    _id: id,
    circleType: "circle",
    enabledModules: ["repository"],
    userGroups: [{ handle: "editors", name: "Editors", title: "Editor", description: "", accessLevel: 400 }],
    accessRules: { home: { view: ["everyone"] } },
};
let viewer: string | undefined;
let writes = 0;
mock.module("@/lib/auth/auth", () => ({
    getAuthenticatedUserDid: async () => viewer,
    isAuthorized: async (did: string, circleId: string, feature: typeof features.settings.edit_access_rules) =>
        did === admin && circleId === id && feature === features.settings.edit_access_rules,
}));
mock.module("@/lib/data/circle", () => ({
    getCircleById: async () => structuredClone(circle),
    getCirclePath: async () => "/circles/fixture/",
}));
mock.module("@/lib/data/db", () => ({
    Circles: {
        findOne: async () => null,
        async updateOne(filter: { accessSettingsVersion: unknown }, { $set }: { $set: Record<string, unknown> }) {
            await Promise.resolve();
            if (circle.accessSettingsVersion && circle.accessSettingsVersion !== filter.accessSettingsVersion) {
                return { matchedCount: 0 };
            }
            writes++;
            for (const [path, value] of Object.entries($set)) {
                const [, module, rule] = path.split(".");
                if (path === "accessSettingsVersion") circle.accessSettingsVersion = value as string;
                else ((circle.accessRules ??= {})[module] ??= {})[rule] = value as string[];
            }
            return { matchedCount: 1 };
        },
    },
}));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));
const { saveAccessRules } = await import("./actions");
const submit = (accessRules: unknown, version = circle.accessSettingsVersion ?? null) =>
    saveAccessRules({
        _id: id,
        version,
        accessRules: accessRules as Parameters<typeof saveAccessRules>[0]["accessRules"],
    });

test("Access Rules reject malformed and unknown permissions before any write", async () => {
    const grant = { repository: { view: ["editors"], upload: ["editors"], manage_catalog: [] } };
    for (const actor of [undefined, editor]) {
        viewer = actor;
        assert.equal((await submit(grant)).success, false);
    }
    viewer = admin;
    for (const invalid of [
        undefined,
        null,
        [],
        new Date(),
        { repository: new Date() },
        { repository: { view: ["everyone"] } },
        { repository: { view: Array(2) } },
        { repository: { view: ["archived"] } },
        { repository: { unknown: [] } },
        { repository: { view: "editors" } },
        { "repository.upload": {} },
        { general: { unknown: [] } },
        { general: { view: ["unknown"] } },
        { home: { view: ["members"] }, repository: { upload: [false] } },
    ]) {
        assert.equal((await submit(invalid)).success, false, JSON.stringify(invalid));
    }
    assert.equal(writes, 0);
    assert.deepEqual(structuredClone(circle.accessRules), { home: { view: ["everyone"] } });
    assert.equal((await submit(grant)).success, true);
    assert.deepEqual(circle.accessRules?.repository, {
        view: ["admins", "editors"],
        upload: ["admins", "editors"],
        manage_catalog: ["admins"],
    });
    const access = () =>
        getRepositoryAccess(editor, id, {
            findCircle: async () => structuredClone(circle),
            findMember: async () => ({ userDid: editor, circleId: id, userGroups: ["editors"] }),
        });
    assert.deepEqual(await access(), { canReview: false, canUpload: true, canManage: false, canRecycle: false });

    const version = circle.accessSettingsVersion!;
    assert.equal((await submit({ home: { view: ["everyone"] } })).success, true);
    assert.equal(writes, 1);
    const [revoke, unrelated] = await Promise.all([
        submit({ repository: { view: [] } }, version),
        submit({ home: { view: ["members"] } }, version),
    ]);
    assert.equal(revoke.success, true);
    assert.equal(unrelated.success, false);
    assert.equal(unrelated.conflict, true);
    assert.match(unrelated.message!, /Reload settings/);
    assert.equal(await access(), null);
    assert.deepEqual(circle.accessRules?.repository.upload, ["admins", "editors"]);
    const stale = await submit({ repository: { view: ["editors"] } }, version);
    assert.equal(stale.conflict, true);
    assert.equal(writes, 2);
    assert.equal(await access(), null);
});
