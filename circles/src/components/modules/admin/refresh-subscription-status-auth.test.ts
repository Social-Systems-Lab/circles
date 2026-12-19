// @ts-expect-error Bun's runtime test API is available when this test is run with `bun test`.
import { beforeEach, describe, expect, mock, test } from "bun:test";

const TARGET_USER_ID = "64a000000000000000000001";
const defaultTargetUser = {
    _id: TARGET_USER_ID,
    subscription: { donorboxDonorId: "donor-1" },
};

const ADMIN_DID = "did:test:admin";
let actorDid: string | undefined;
let actor: { circleType: unknown; isAdmin?: unknown } | null;
type AdminFixture = { _id: string; did: string; circleType: unknown; isAdmin?: unknown };
type RecipientQuery = {
    circleType?: string;
    did?: { $ne: string };
    $expr?: { $and: Array<{ $eq: [string, unknown] }> };
};
let adminFixtures: AdminFixture[];
let hydratedRecipients: Map<string, AdminFixture>;
let recipientLookups: string[];
let settingsReads: number;
let settingsWrites: unknown[];

const selectAdmins = (filter: RecipientQuery) =>
    adminFixtures.filter(
        (record) =>
            record.did !== filter.did?.$ne &&
            filter.$expr?.$and.every(({ $eq: [field, value] }) => record[field.slice(1) as keyof AdminFixture] === value),
    );
let targetUser: typeof defaultTargetUser | { _id: string; subscription?: undefined } = defaultTargetUser;
let targetLookupCount = 0;
let writes: Array<{ filter: unknown; update: unknown }> = [];
let revalidatedPaths: string[] = [];

const circles = {
    find: (filter: RecipientQuery) => ({
        toArray: async () =>
            filter.circleType
                ? adminFixtures.filter((record) => record.circleType === filter.circleType)
                : selectAdmins(filter),
    }),
    findOne: async (filter: { did?: string }) => {
        if (filter.did) {
            return filter.did === actorDid ? actor : null;
        }
        targetLookupCount++;
        return targetUser;
    },
    updateOne: async (filter: unknown, update: unknown) => {
        writes.push({ filter, update });
        return { matchedCount: 1, modifiedCount: 1 };
    },
};

mock.module("next/navigation", () => ({
    redirect: (target: string) => {
        throw new Error(`redirect:${target}`);
    },
}));
mock.module("next/cache", () => ({
    revalidatePath: (path: string) => revalidatedPaths.push(path),
}));
mock.module("@/lib/data/db", () => ({
    Circles: circles,
    Notifications: {},
    db: { collection: () => circles },
}));
mock.module("@/lib/data/circle", () => ({ deleteCircle: async () => undefined, getCircleById: async () => null }));
mock.module("@/lib/auth/auth", () => ({
    getAuthenticatedUserDid: async () => actorDid,
    getServerPublicKey: async () => "",
}));
mock.module("@/lib/data/user", () => ({
    getUserPrivate: async (did: string) => {
        recipientLookups.push(did);
        return hydratedRecipients.get(did);
    },
    getUserByDid: async () => null,
}));
mock.module("@/lib/data/notifications", () => ({
    sendNotifications: async () => undefined,
    sendUserVerificationRejectedNotification: async () => undefined,
    sendUserVerifiedNotification: async () => undefined,
}));
mock.module("@/lib/data/email", () => ({ sendEmail: async () => undefined }));
mock.module("@/lib/data/server-settings", () => ({
    getServerSettings: async () => {
        settingsReads++;
        return { openaiKey: "fixture-openai", mapboxKey: "fixture-mapbox" };
    },
    registerServer: async () => undefined,
    updateServerSettings: async (values: unknown) => {
        settingsWrites.push(values);
    },
    urlIsLocal: () => false,
}));
mock.module("@/lib/data/vdb", () => ({ upsertVdbCollections: async () => undefined }));
mock.module("@/lib/data/system-message-templates", () => ({
    getWelcomeTemplateDraft: async () => null,
    saveWelcomeTemplate: async () => undefined,
}));
mock.module("@/config/platform-banner", () => ({ PLATFORM_BANNER_TYPES: [] }));
mock.module("@/lib/data/system-banners", () => ({
    getWelcomeBannerDraft: async () => null,
    saveWelcomeBanner: async () => undefined,
}));
mock.module("@/lib/data/platform-broadcasts", () => ({
    createPlatformBroadcastMessage: async () => undefined,
    deletePlatformBroadcastMessage: async () => undefined,
    getPlatformBroadcastMessage: async () => null,
    listPlatformBroadcastMessages: async () => [],
    previewPlatformBroadcastForUser: async () => undefined,
    savePlatformBroadcastMessage: async () => undefined,
    syncPlatformBroadcastsForUser: async () => undefined,
    updatePlatformBroadcastMessage: async () => undefined,
}));
mock.module("@/lib/auth/verification", () => ({
    buildUnverifiedUserUpdate: () => ({}),
    buildVerifiedUserSet: () => ({}),
}));
mock.module("@/lib/data/account-lifecycle", () => ({ activateUserAccount: async () => ({}) }));
mock.module("@/lib/data/circle-lifecycle", () => ({ changeCircleModerationStatus: async () => ({}) }));

const {
    getEntitiesByType,
    getSuperAdmins,
    getUserByDidAction,
    refreshSubscriptionStatus,
    saveGlobalServerSettings,
    toggleManualMembership,
    toggleSuperAdmin,
} = await import("./actions");
const { getVerificationAdmins } = await import("@/lib/data/verification-workflow");
const { saveServerSettings } = await import("@/app/circles/[handle]/settings/server-settings/actions");
const { default: LegacyServerSettingsPage } = await import("@/app/circles/[handle]/settings/server-settings/page");

const setFetchResponse = (response: { ok: boolean; json: () => Promise<unknown> }) => {
    globalThis.fetch = mock(async () => response) as unknown as typeof fetch;
};

beforeEach(() => {
    actorDid = ADMIN_DID;
    actor = { circleType: "user", isAdmin: true };
    targetUser = defaultTargetUser;
    targetLookupCount = 0;
    writes = [];
    revalidatedPaths = [];
    adminFixtures = [];
    hydratedRecipients = new Map();
    recipientLookups = [];
    settingsReads = 0;
    settingsWrites = [];
    process.env.DONORBOX_API_USER = "test-user";
    process.env.DONORBOX_API_KEY = "test-key";
    setFetchResponse({ ok: true, json: async () => [] });
});

describe("refreshSubscriptionStatus authorization", () => {
    test("unauthenticated callers fail before target lookup, fetch, or writes", async () => {
        actorDid = undefined;

        const result = await refreshSubscriptionStatus(TARGET_USER_ID);

        expect(result).toEqual({ success: false, message: "Unauthorized: superadmin access required." });
        expect(targetLookupCount).toBe(0);
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    });

    test("non-admin callers fail before target lookup, fetch, or writes", async () => {
        actor = { circleType: "user", isAdmin: false };

        const result = await refreshSubscriptionStatus(TARGET_USER_ID);

        expect(result.success).toBe(false);
        expect(targetLookupCount).toBe(0);
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    });

    test("authorized admins refresh an active subscription", async () => {
        setFetchResponse({
            ok: true,
            json: async () => [
                {
                    status: "active",
                    plan_id: "plan-1",
                    id: "subscription-1",
                    amount: "25.00",
                    currency: "USD",
                    created_at: "2026-01-01T00:00:00.000Z",
                    last_payment_date: "2026-11-01T00:00:00.000Z",
                },
            ],
        });

        const result = await refreshSubscriptionStatus(TARGET_USER_ID);

        expect(result.success).toBe(true);
        expect(targetLookupCount).toBe(1);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(writes).toHaveLength(1);
        expect((writes[0].filter as { _id: { toString: () => string } })._id.toString()).toBe(TARGET_USER_ID);
        expect(writes[0]).toMatchObject({
            update: {
                $set: {
                    isMember: true,
                    subscription: {
                        donorboxPlanId: "plan-1",
                        donorboxSubscriptionId: "subscription-1",
                        status: "active",
                    },
                },
            },
        });
        expect(revalidatedPaths).toEqual(["/admin"]);
    });

    test("authorized admins preserve the inactive-subscription behavior", async () => {
        const result = await refreshSubscriptionStatus(TARGET_USER_ID);

        expect(result.success).toBe(true);
        expect(writes[0]).toMatchObject({
            update: { $set: { isMember: false, subscription: { status: "inactive" } } },
        });
    });

    test("authorized admins do not write when Donorbox fails", async () => {
        setFetchResponse({ ok: false, json: async () => ({ error: "test failure" }) });

        const result = await refreshSubscriptionStatus(TARGET_USER_ID);

        expect(result).toEqual({ success: false, message: "Failed to fetch subscription status from Donorbox." });
        expect(writes).toEqual([]);
    });

    test("authorized admins do not fetch or write when the target has no Donorbox donor ID", async () => {
        targetUser = { _id: TARGET_USER_ID };

        const result = await refreshSubscriptionStatus(TARGET_USER_ID);

        expect(result).toEqual({ success: false, message: "User does not have a Donorbox donor ID." });
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    });

    test("authorized admins do not fetch or write when Donorbox credentials are missing", async () => {
        delete process.env.DONORBOX_API_USER;

        const result = await refreshSubscriptionStatus(TARGET_USER_ID);

        expect(result).toEqual({ success: false, message: "Donorbox credentials are not configured." });
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    });
});

test("platform administrator actions require a user account with a stored boolean true", async () => {
    for (const isAdmin of [undefined, false, "false", "true", 1, [true], {}]) {
        actor = { circleType: "user", isAdmin };
        await expect(toggleSuperAdmin(TARGET_USER_ID, true)).rejects.toThrow("Unauthorized");
    }
    actor = { circleType: "circle", isAdmin: true };
    await expect(toggleSuperAdmin(TARGET_USER_ID, true)).rejects.toThrow("Unauthorized");
    expect(writes).toEqual([]);

    actor = { circleType: "user", isAdmin: true };
    expect((await toggleSuperAdmin(TARGET_USER_ID, "true" as unknown as boolean)).success).toBe(false);
    expect(writes).toEqual([]);

    expect((await toggleSuperAdmin(TARGET_USER_ID, true)).success).toBe(true);
    expect(writes).toMatchObject([{ filter: { circleType: "user" }, update: { $set: { isAdmin: true } } }]);
});

test("admin-only account lookup and membership changes authorize the actor first", async () => {
    actor = { circleType: "user", isAdmin: false };
    await expect(getUserByDidAction("did:test:target")).rejects.toThrow("Unauthorized");
    expect((await toggleManualMembership(TARGET_USER_ID, true)).success).toBe(false);
    expect(writes).toEqual([]);

    actor = { circleType: "user", isAdmin: true };
    expect(await getUserByDidAction("did:test:target")).toBeNull();
    expect((await toggleManualMembership(TARGET_USER_ID, true)).success).toBe(true);
    expect(writes).toMatchObject([
        { filter: { circleType: "user" }, update: { $set: { manualMember: true, isMember: true } } },
    ]);
});

test("verification recipients and the admin roster select only scalar user records with boolean true", async () => {
    const eligible = { _id: "eligible", did: "did:fixture:eligible", circleType: "user", isAdmin: true };
    const demoted = { ...eligible, _id: "demoted", did: "did:fixture:demoted" };
    const malformedRoles = [undefined, false, "true", "false", 1, [true], {}].map((isAdmin, index) => ({
        ...eligible,
        _id: `invalid-role-${index}`,
        did: `did:fixture:invalid-role-${index}`,
        isAdmin,
    }));
    adminFixtures = [
        eligible,
        demoted,
        ...malformedRoles,
        { ...eligible, _id: "circle", did: "did:fixture:circle", circleType: "circle" },
        { ...eligible, _id: "array", did: "did:fixture:array", circleType: ["user"] },
    ];
    hydratedRecipients.set(eligible.did, eligible);
    hydratedRecipients.set(demoted.did, { ...demoted, isAdmin: [true] });

    expect((await getSuperAdmins()).map((admin) => admin.did)).toEqual([eligible.did, demoted.did]);
    expect((await getEntitiesByType("user")).filter((user) => user.isAdmin).map((user) => user.did)).toEqual([
        eligible.did,
        demoted.did,
    ]);
    expect((await getVerificationAdmins()).map((admin) => admin.did)).toEqual([eligible.did]);
    expect(recipientLookups).toEqual([eligible.did, demoted.did]);

    recipientLookups = [];
    expect(await getVerificationAdmins(eligible.did)).toEqual([]);
    expect(recipientLookups).toEqual([demoted.did]);
});

test("the legacy settings page redirects and its action still requires strict admin authorization", async () => {
    expect(LegacyServerSettingsPage).toThrow("redirect:/admin?tab=server-settings");
    for (const isAdmin of [undefined, false, "true", [true]]) {
        actor = { circleType: "user", isAdmin };
        expect((await saveServerSettings({ name: "Fixture" })).success).toBe(false);
    }
    actorDid = undefined;
    expect((await saveServerSettings({ name: "Fixture" })).success).toBe(false);
    expect(settingsReads).toBe(0);
    expect(settingsWrites).toEqual([]);
});

test("the current admin settings action validates input and preserves stored optional integrations", async () => {
    const values = { name: "Fixture", url: "https://fixture.invalid", jwtSecret: "synthetic-value" };
    expect((await saveGlobalServerSettings({ ...values, url: "invalid" })).success).toBe(false);
    expect(settingsWrites).toEqual([]);
    expect((await saveGlobalServerSettings({ ...values, openaiKey: "", mapboxKey: "" })).success).toBe(true);
    expect(settingsWrites).toEqual([{ ...values, openaiKey: "fixture-openai", mapboxKey: "fixture-mapbox" }]);
});
