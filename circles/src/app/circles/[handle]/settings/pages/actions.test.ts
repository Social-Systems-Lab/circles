import assert from "node:assert/strict";
// @ts-expect-error The test module comes from the Bun runtime.
import { beforeEach, mock, test } from "bun:test";

const circleId = "0123456789abcdef01234567";
const did = "did:fixture:owner";
const circle = { _id: circleId, circleType: "user", did, enabledModules: ["home", "settings", "repository", "projects"] };
let allowed: boolean;
let backend: boolean;
let meeting: boolean;
let conflict: boolean;
const writes: Array<{ next: string[]; expected: string[] | null }> = [];

mock.module("@/lib/data/circle", () => ({
    getCircleById: async () => circle,
    getCirclePath: async () => "/circles/fixture/",
    updateCircle: async (
        update: { enabledModules: string[] },
        actor: string,
        dependencies: undefined,
        state: { enabledModules: string[] | null },
    ) => {
        assert.equal(actor, did);
        assert.equal(dependencies, undefined);
        if (conflict) throw new Error("Module settings could not be saved. Reload the page and try again.");
        writes.push({ next: update.enabledModules, expected: state.enabledModules });
    },
}));
mock.module("next/cache", () => ({ revalidatePath: () => undefined }));
mock.module("@/lib/auth/auth", () => ({
    getAuthenticatedUserDid: async () => did,
    isAuthorized: async () => allowed,
}));
mock.module("@/lib/auth/superadmin", () => ({ isSuperAdminDid: async () => false }));
mock.module("@/lib/data/repository-access", () => ({ isRepositoryBackendEnabled: () => backend }));
mock.module("@/lib/event-meeting", () => ({
    configuredMeetingOrigin: () => meeting ? "http://localhost:3214" : undefined,
}));

const { savePages } = await import("./actions");
const events = { handle: "events", enabled: true };
const repository = { handle: "repository", enabled: false };

beforeEach(() => {
    allowed = true;
    backend = false;
    meeting = true;
    conflict = false;
    writes.length = 0;
});

test("Events planning updates only Events and retains hidden Repository and other current settings", async () => {
    assert.equal((await savePages({ circleId, changes: [events], planEvent: true })).success, true);
    assert.deepEqual(writes, [{
        next: [...circle.enabledModules, "events"],
        expected: circle.enabledModules,
    }]);
});

test("ordinary Repository updates preserve unrelated selections and respect the backend switch", async () => {
    assert.equal((await savePages({ circleId, changes: [repository], planEvent: false })).success, false);
    assert.equal(writes.length, 0);
    backend = true;
    assert.equal((await savePages({ circleId, changes: [repository], planEvent: false })).success, true);
    assert.deepEqual(writes[0]?.next, ["home", "settings", "projects"]);
});

test("planning cannot edit other modules; unavailable or unauthorized planning makes no write", async () => {
    backend = true;
    assert.equal((await savePages({ circleId, changes: [events, repository], planEvent: true })).success, false);
    meeting = false;
    assert.equal((await savePages({ circleId, changes: [events], planEvent: true })).success, false);
    meeting = true;
    allowed = false;
    assert.equal((await savePages({ circleId, changes: [events], planEvent: true })).success, false);
    assert.equal(writes.length, 0);
});

test("a concurrent module conflict returns a reload message with no misleading success", async () => {
    conflict = true;
    const result = await savePages({ circleId, changes: [events], planEvent: true });
    assert.equal(result.success, false);
    assert.match(result.message ?? "", /Reload the page/);
    assert.equal(writes.length, 0);
});
