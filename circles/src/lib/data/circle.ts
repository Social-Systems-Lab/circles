// circle.ts - circle creation and management

import {
    Circle,
    CirclePublishStatus,
    CircleType,
    PlatformMetrics,
    Post,
    ServerSettings,
    SortingOptions,
    WithMetric,
} from "@/models/models";
import { getServerSettings } from "./server-settings";
import {
    Circles, Members, MembershipRequests, Feeds, Posts, ChatRooms, ChatRoomMembers,
    RepositoryDocuments, RepositoryCategories, RepositoryQuotas, PrivateMediaCollection,
} from "./db";
import { beginRepositoryCircleDeletion } from "./repository-circle-deletion";
import { createRepositoryQuotaStore } from "./repository-quota";
import { ObjectId } from "mongodb";
import {
    REPOSITORY_PUBLICATION_BUSY,
    recoverCircleRepositoryPublication,
    repositoryPublicationIdle,
} from "./repository-publication";
import { getDefaultAccessRules, defaultUserGroups, getDefaultModules } from "./constants";
import { getMetrics } from "../utils/metrics";
import { upsertVbdCircles } from "./vdb";
import { deleteCircleAfterPublicVectorPurge } from "./derived-vector-reconciliation";
import { applyPublicMapMetricsAndSort } from "./public-map-metrics";
import { createDefaultChatRooms, getChatRoomByHandle, updateChatRoom } from "./chat";
import { createDefaultFeed } from "./feed";
import path from "path";
import fs from "fs";
import { USERS_DIR } from "../auth/auth";
import { getDefaultHeroImage, hasCircleImages } from "@/lib/default-heroes";
import {
    isServerDerivedMapVisibleCircle,
    markMapEligiblePersonalProfile,
    type MapVisibleCircle,
} from "@/lib/map-visibility";
import { assertCanonicalUserHandle, assertCanonicalUserHandleChange } from "@/lib/auth/canonical-user-handle";
import { assertCircleWritesAllowed } from "@/lib/data/circle-lifecycle-policy";
import { getDiscoverableLifecycleQuery } from "@/lib/data/circle-lifecycle-policy";
import {
    assertCanSetCircleVisibility,
    assertGenericCircleUpdateDoesNotChangeVisibility,
    getViewerCircleDiscoveryQuery,
    getViewerCircleDiscoveryContext,
} from "@/lib/data/circle-visibility-policy";
import {
    buildCircleListQuery,
    buildCommunityRelatedCirclesQuery,
    buildDiscoverableCircleIdsQuery,
    buildSwipeCircleQuery,
    canViewUnpublishedInventoryCircle,
    getCircleRelationshipToCurrentCircle,
    getPublishedCircleQuery,
    sanitizeCircleDiscoveryResult,
} from "@/lib/data/circle-discovery-queries";
export {
    buildCircleListQuery,
    buildCommunityRelatedCirclesQuery,
    buildDiscoverableCircleIdsQuery,
    buildSwipeCircleQuery,
    getPublishedCircleQuery,
    sanitizeCircleDiscoveryResult,
} from "@/lib/data/circle-discovery-queries";

export const SAFE_CIRCLE_PROJECTION = {
    _id: 1,
    did: 1,
    publicKey: 1,
    name: 1,
    type: 1,
    email: 1,
    handle: 1,
    picture: 1,
    images: 1,
    description: 1,
    mission: 1,
    isPublic: 1,
    showAdminsPublicly: 1,
    isVerified: 1,
    verificationStatus: 1,
    isMember: 1,
    manualMember: 1,
    accountStatus: 1,
    isFoundingMember: 1,
    foundingMemberNumber: 1,
    foundingMemberGrantedAt: 1,
    userGroups: 1,
    enabledModules: 1,
    accessRules: 1,
    accessSettingsVersion: 1,
    members: 1,
    questionnaire: 1,
    parentCircleId: 1,
    affiliatedCircleIds: 1,
    circleLevel: 1,
    createdBy: 1,
    createdAt: 1,
    circleType: 1,
    publishStatus: 1,
    moderationStatus: 1,
    visibility: 1,
    moderationStatusChangedAt: 1,
    moderationStatusChangedBy: 1,
    interests: 1,
    offers_needs: 1,
    location: 1,
    causes: 1,
    skills: 1,
    offers: 1,
    engagements: 1,
    needs: 1,
    completedOnboardingSteps: 1,
    metadata: 1, // Include metadata for shadow post IDs
    socialLinks: 1,
    websiteUrl: 1,
    representsOrganization: 1,
    organizationName: 1,
    officialEmail: 1,
    donationIntent: 1,
    bookmarkedCircles: 1,
    pinnedCircles: 1,
    hiddenCancelledEventIds: 1,
} as const;

const DISCOVERY_CIRCLE_PROJECTION = {
    _id: 1,
    did: 1,
    name: 1,
    handle: 1,
    picture: 1,
    images: 1,
    description: 1,
    content: 1,
    mission: 1,
    isPublic: 1,
    isEmailVerified: 1,
    isVerified: 1,
    verificationStatus: 1,
    isMember: 1,
    accountStatus: 1,
    isFoundingMember: 1,
    foundingMemberNumber: 1,
    members: 1,
    createdAt: 1,
    circleType: 1,
    publishStatus: 1,
    moderationStatus: 1,
    visibility: 1,
    interests: 1,
    location: 1,
    causes: 1,
    skills: 1,
    websiteUrl: 1,
    representsOrganization: 1,
    organizationName: 1,
} as const;

const toDiscoveryMapCircle = (circle: Circle): MapVisibleCircle => {
    const {
        content: _content,
        communityGuidelinesAcceptance: _communityGuidelinesAcceptance,
        accountStatus: _accountStatus,
        isEmailVerified: _isEmailVerified,
        ...discoveryCircle
    } = circle;
    return markMapEligiblePersonalProfile(discoveryCircle as Circle);
};

export const getCirclesByIds = async (ids: string[]): Promise<Circle[]> => {
    let objectIds = ids.map((id) => new ObjectId(id));
    let circles = await Circles.find({ _id: { $in: objectIds } }, { projection: SAFE_CIRCLE_PROJECTION }).toArray();
    circles.forEach((circle: Circle) => {
        if (circle._id) {
            circle._id = circle._id.toString();
        }
    });
    return circles;
};

export const getDiscoverableCirclesByIds = async (ids: string[], viewerDid?: string): Promise<Circle[]> => {
    const objectIds = ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    if (objectIds.length === 0) return [];
    const discoveryQuery = await getViewerCircleDiscoveryQuery(viewerDid);
    const circles = await Circles.find(buildDiscoverableCircleIdsQuery(objectIds, discoveryQuery), {
        projection: SAFE_CIRCLE_PROJECTION,
    }).toArray();
    circles.forEach((circle: Circle) => {
        if (circle._id) circle._id = circle._id.toString();
    });
    return circles.map(sanitizeCircleDiscoveryResult);
};

export const getCirclesByDids = async (dids: string[]): Promise<Circle[]> => {
    let circles = await Circles.find({ did: { $in: dids } }, { projection: SAFE_CIRCLE_PROJECTION }).toArray();
    circles.forEach((circle: Circle) => {
        if (circle._id) {
            circle._id = circle._id.toString();
        }
    });
    return circles;
};

export const getDefaultCircle = async (inServerConfig: ServerSettings | null = null): Promise<Circle> => {
    if (process.env.IS_BUILD === "true") {
        return createDefaultCircle();
    }

    let serverConfig = inServerConfig ?? (await getServerSettings());
    let circle = (await Circles.findOne(
        { _id: new ObjectId(serverConfig?.defaultCircleId) },
        { projection: SAFE_CIRCLE_PROJECTION },
    )) as Circle;

    if (!circle) {
        return createDefaultCircle();
    }

    if (circle._id) {
        circle._id = circle._id.toString();
    }

    return circle;
};

export const getCirclePublishStatus = (circle?: Partial<Circle> | null): CirclePublishStatus =>
    circle?.publishStatus ?? "published";

export const isCirclePublished = (circle?: Partial<Circle> | null): boolean =>
    getCirclePublishStatus(circle) === "published";

export { getDiscoverableLifecycleQuery } from "@/lib/data/circle-lifecycle-policy";

export const getSwipeCircles = async (viewerDid?: string): Promise<MapVisibleCircle[]> => {
    const discoveryQuery = await getViewerCircleDiscoveryQuery(viewerDid);

    const circles = await Circles.find(buildSwipeCircleQuery(discoveryQuery), {
        projection: DISCOVERY_CIRCLE_PROJECTION,
    }).toArray();

    const mapCircles = circles.filter(isServerDerivedMapVisibleCircle).map(toDiscoveryMapCircle);

    mapCircles.forEach((circle) => {
        if (circle._id) {
            circle._id = circle._id.toString();
        }
    });
    //circles = filterLocations(circles) as any[];
    return mapCircles.map(sanitizeCircleDiscoveryResult);
};

export const getCircles = async (
    parentCircleId?: string,
    circleType?: CircleType,
    sdgHandles?: string[],
    userDid?: string,
    includeCreated?: boolean,
    includeMember?: boolean,
): Promise<Circle[]> => {
    const discoveryContext = await getViewerCircleDiscoveryContext(userDid);
    const discoveryQuery = discoveryContext.query;
    let includeCreatedBy: string | undefined;
    let includeMemberCircleIds: ObjectId[] = [];

    if (userDid && circleType === "circle") {
        const userCircle = await Circles.findOne({ did: userDid, circleType: "user" });
        if (userCircle && userCircle._id.toString() === parentCircleId) {
            if (includeCreated) {
                includeCreatedBy = userDid;
            }
            if (includeMember) {
                includeMemberCircleIds = discoveryContext.memberCircleIds.map((circleId) => new ObjectId(circleId));
            }
        }
    }

    const query = buildCircleListQuery({
        parentCircleId,
        circleType,
        sdgHandles,
        discoveryQuery,
        includeCreatedBy,
        includeMemberCircleIds,
    });

    let circles = await Circles.find(query, { projection: SAFE_CIRCLE_PROJECTION }).toArray();
    circles.forEach((circle: Circle) => {
        if (circle._id) {
            circle._id = circle._id.toString();
        }
    });
    //circles = filterLocations(circles) as any[];
    return circles.map(sanitizeCircleDiscoveryResult);
};

export const countCirclesAndUsers = async (): Promise<PlatformMetrics> => {
    const discoveryQuery = await getViewerCircleDiscoveryQuery(undefined);
    const circles = await Circles.countDocuments({
        $and: [{ circleType: "circle" }, getPublishedCircleQuery(), discoveryQuery],
    });
    const users = await Circles.countDocuments({
        $and: [{ circleType: "user" }, getPublishedCircleQuery(), discoveryQuery],
    });

    return { circles, users };
};

export const getCirclesWithMetrics = async (
    userDid?: string,
    parentCircleId?: string,
    sort?: SortingOptions,
    circleType?: CircleType,
    sdgHandles?: string[],
    includeCreated?: boolean,
    includeMember?: boolean,
): Promise<WithMetric<Circle>[]> => {
    let circles = (await getCircles(
        parentCircleId,
        circleType,
        sdgHandles,
        userDid,
        includeCreated,
        includeMember,
    )) as WithMetric<Circle>[];

    console.log("🔍 [DB] getCirclesWithMetrics query:", { userDid, parentCircleId, sort, circleType });
    const currentDate = new Date();
    let user = undefined;
    if (userDid) {
        user = (await Circles.findOne({ did: userDid }, { projection: SAFE_CIRCLE_PROJECTION })) ?? undefined;
    }

    // get metrics for each circle
    for (const circle of circles) {
        circle.metrics = await getMetrics(user, circle, currentDate, sort);
    }

    // sort circles by rank
    circles.sort((a, b) => (a.metrics?.rank ?? 0) - (b.metrics?.rank ?? 0));

    console.log("🔍 [DB] getCirclesWithMetrics result:", {
        count: circles.length,
        userDid,
        parentCircleId,
        sort,
        circleType,
    });
    return circles;
};

export type CircleRelationshipToCurrentCircle = "child" | "affiliate";
export type CircleWithRelationship = WithMetric<Circle> & {
    relationshipToCurrentCircle?: CircleRelationshipToCurrentCircle;
};

export const getCommunityCirclesWithRelationships = async (
    userDid: string | undefined,
    circleId: string,
    sort?: SortingOptions,
    sdgHandles?: string[],
    includeCreated?: boolean,
    includeMember?: boolean,
): Promise<CircleWithRelationship[]> => {
    const discoveryContext = await getViewerCircleDiscoveryContext(userDid);
    const user = userDid
        ? ((await Circles.findOne({ did: userDid }, { projection: SAFE_CIRCLE_PROJECTION })) ?? undefined)
        : undefined;
    const isOwnProfile = Boolean(user && user.circleType === "user" && user._id?.toString() === circleId);
    const includeCreatedBy = isOwnProfile && includeCreated ? userDid : undefined;
    const includeMemberCircleIds =
        isOwnProfile && includeMember
            ? discoveryContext.memberCircleIds.map((memberCircleId) => new ObjectId(memberCircleId))
            : [];
    const query = buildCommunityRelatedCirclesQuery(
        circleId,
        discoveryContext.query,
        sdgHandles,
        includeCreatedBy,
        includeMemberCircleIds,
    );

    const circles = (await Circles.find(query, {
        projection: SAFE_CIRCLE_PROJECTION,
    }).toArray()) as CircleWithRelationship[];
    const dedupedById = new Map<string, CircleWithRelationship>();

    for (const circle of circles) {
        if (circle._id) {
            circle._id = circle._id.toString();
        }

        const id = circle._id?.toString?.();
        if (!id) {
            continue;
        }

        const relationshipToCurrentCircle = getCircleRelationshipToCurrentCircle(circle, circleId);

        if (!isCirclePublished(circle)) {
            const canViewDraft = await canViewUnpublishedInventoryCircle(circle, userDid, async (draftCircleId) => {
                const [{ isAuthorized }, { features }] = await Promise.all([
                    import("@/lib/auth/auth"),
                    import("@/lib/data/constants"),
                ]);
                return isAuthorized(userDid, draftCircleId, features.settings.edit_about);
            });
            if (!canViewDraft) continue;
        }

        const existing = dedupedById.get(id);

        if (!existing || relationshipToCurrentCircle === "child") {
            dedupedById.set(id, {
                ...sanitizeCircleDiscoveryResult(circle),
                ...(relationshipToCurrentCircle ? { relationshipToCurrentCircle } : {}),
            });
        }
    }

    const relatedCircles = Array.from(dedupedById.values());
    const currentDate = new Date();

    for (const circle of relatedCircles) {
        circle.metrics = await getMetrics(user, circle, currentDate, sort);
    }

    relatedCircles.sort((a, b) => (a.metrics?.rank ?? 0) - (b.metrics?.rank ?? 0));
    return relatedCircles;
};

export const getAffiliatedCirclesForCircle = async (circleId: string): Promise<Circle[]> => {
    const circles = await Circles.find(
        {
            circleType: "circle",
            affiliatedCircleIds: circleId,
        },
        { projection: SAFE_CIRCLE_PROJECTION },
    ).toArray();

    circles.forEach((circle: Circle) => {
        if (circle._id) {
            circle._id = circle._id.toString();
        }
    });

    return circles;
};

export const getDiscoverableAffiliatedCirclesForCircle = async (
    circleId: string,
    viewerDid?: string,
): Promise<Circle[]> => {
    const discoveryQuery = await getViewerCircleDiscoveryQuery(viewerDid);
    const circles = await Circles.find(
        { $and: [{ circleType: "circle", affiliatedCircleIds: circleId }, discoveryQuery] },
        { projection: SAFE_CIRCLE_PROJECTION },
    ).toArray();
    circles.forEach((circle: Circle) => {
        if (circle._id) circle._id = circle._id.toString();
    });
    return circles.map(sanitizeCircleDiscoveryResult);
};

export const getMetricsForCircles = async (
    circles: WithMetric<Circle>[],
    userDid: string | undefined,
    sort?: SortingOptions,
) => {
    const currentDate = new Date();
    let user = undefined;
    if (userDid) {
        user = (await Circles.findOne({ did: userDid }, { projection: SAFE_CIRCLE_PROJECTION })) ?? undefined;
    }

    // get metrics for each circle
    for (const circle of circles) {
        circle.metrics = await getMetrics(user, circle, currentDate, sort);
    }

    // sort circles by rank
    circles.sort((a, b) => (a.metrics?.rank ?? 0) - (b.metrics?.rank ?? 0));
    return circles;
};

export const getPublicMapMetricsForCircles = async (
    circles: WithMetric<Circle>[],
    userDid: string | undefined,
    sort?: SortingOptions,
) => {
    const user = userDid
        ? ((await Circles.findOne({ did: userDid }, { projection: SAFE_CIRCLE_PROJECTION })) ?? undefined)
        : undefined;
    return applyPublicMapMetricsAndSort(circles, user, new Date(), getMetrics, sort);
};

export const createDefaultCircle = (): Circle => {
    let circle: Circle = {
        name: "Kamooni",
        description: "Connect. Collaborate. Create Change.",
        handle: "default",
        picture: { url: "/images/default-picture.png" },
        userGroups: defaultUserGroups,
        enabledModules: getDefaultModules("circle"),
        accessRules: getDefaultAccessRules(),
        questionnaire: [],
        isPublic: true,
        showAdminsPublicly: false,
        circleType: "circle",
        circleLevel: "top_level",
        publishStatus: "published",
    };
    return circle;
};

export type CreateCircleDependencies = {
    assertCanSetCircleVisibility: typeof assertCanSetCircleVisibility;
    findCircleByHandle: (handle: string) => Promise<Circle | null>;
    insertCircle: (circle: Circle) => Promise<{ insertedId: ObjectId }>;
    upsertVbdCircles: typeof upsertVbdCircles;
    createDefaultChatRooms: typeof createDefaultChatRooms;
    createDefaultFeed: typeof createDefaultFeed;
};

const getDefaultCreateCircleDependencies = (): CreateCircleDependencies => ({
    assertCanSetCircleVisibility,
    findCircleByHandle: (handle) => Circles.findOne({ handle }, { projection: SAFE_CIRCLE_PROJECTION }),
    insertCircle: (circle) => Circles.insertOne(circle),
    upsertVbdCircles,
    createDefaultChatRooms,
    createDefaultFeed,
});

export const createCircle = async (
    circle: Circle,
    authenticatedUserDid: string,
    dependencies: CreateCircleDependencies = getDefaultCreateCircleDependencies(),
): Promise<Circle> => {
    if (!circle?.name || !circle?.handle) {
        throw new Error("Missing required fields");
    }
    if (!authenticatedUserDid) {
        // Ensure we have the creator's DID
        throw new Error("Authenticated user DID is required to create a circle.");
    }
    circle.visibility = circle.visibility ?? "public";
    await dependencies.assertCanSetCircleVisibility({
        actorDid: authenticatedUserDid,
        circleType: circle.circleType ?? "circle",
        visibility: circle.visibility,
    });
    if (circle.circleType === "user") {
        assertCanonicalUserHandle(circle.handle);
    }

    // check if handle is already in use
    let existingCircle = await dependencies.findCircleByHandle(circle.handle);
    if (existingCircle) {
        throw new Error("Handle already in use");
    }

    circle.createdAt = new Date();
    circle.userGroups = defaultUserGroups;

    // Set default enabled modules based on circle type
    let defaultModules = getDefaultModules(circle.circleType ?? "circle");

    // Set the enabledModules
    circle.enabledModules = circle.enabledModules || defaultModules;

    // Set the access rules
    circle.accessRules = getDefaultAccessRules();
    circle.questionnaire = [];
    circle.circleType = circle.circleType || "circle";
    circle.circleLevel = circle.circleLevel || (circle.parentCircleId ? "profile_child" : "top_level");
    circle.publishStatus = circle.publishStatus || (circle.circleType === "user" ? "published" : "draft");
    circle.showAdminsPublicly = circle.showAdminsPublicly ?? false;
    if (circle.visibility !== "secret" && !hasCircleImages(circle.images)) {
        circle.images = [getDefaultHeroImage(circle.handle || circle.did || circle.name)];
    }

    let result = await dependencies.insertCircle(circle);
    circle._id = result.insertedId.toString();

    // update circle embedding
    try {
        await dependencies.upsertVbdCircles([circle]);
    } catch (e) {
        console.error("Failed to upsert circle embedding", e);
    }

    // create circle chat room, passing the creator's DID
    try {
        await dependencies.createDefaultChatRooms(circle._id, authenticatedUserDid);
    } catch (e) {
        console.error("Failed to create chat rooms", e);
    }

    // create default feed
    try {
        await dependencies.createDefaultFeed(circle._id);
    } catch (e) {
        console.error("Failed to create default feed", e);
    }

    return circle;
};

export const getCircleByHandle = async (handle: string): Promise<Circle> => {
    let circle = (await Circles.findOne({ handle: handle }, { projection: SAFE_CIRCLE_PROJECTION })) as Circle;
    if (circle?._id) {
        circle._id = circle._id.toString();
    }
    return circle;
};

export async function getCircleAboutContent(circleId: string): Promise<string | undefined> {
    const circle = await Circles.findOne({ _id: new ObjectId(circleId) }, { projection: { _id: 0, content: 1 } });
    return typeof circle?.content === "string" ? circle.content : undefined;
}

export const getCircleById = async (id: string | null, criteria?: any): Promise<Circle> => {
    let query = id ? { _id: new ObjectId(id) } : criteria;
    let circle = (await Circles.findOne(query, { projection: SAFE_CIRCLE_PROJECTION })) as Circle;

    if (circle?._id) {
        circle._id = circle._id.toString();
    }
    return circle;
};

export const getCircleByDid = async (did: string): Promise<Circle> => {
    let circle = (await Circles.findOne({ did: did }, { projection: SAFE_CIRCLE_PROJECTION })) as Circle;
    if (circle?._id) {
        circle._id = circle._id.toString();
    }
    return circle;
};

export type UpdateCircleDependencies = {
    getCircleById: typeof getCircleById;
    assertCircleWritesAllowed: typeof assertCircleWritesAllowed;
    recoverRepositoryPublication?: typeof recoverCircleRepositoryPublication;
    findCircleByHandle: (filter: Record<string, unknown>) => Promise<Circle | null>;
    updateCircleRecord: (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
    ) => Promise<{ matchedCount: number }>;
    upsertVbdCircles: typeof upsertVbdCircles;
    getChatRoomByHandle: typeof getChatRoomByHandle;
    updateChatRoom: typeof updateChatRoom;
};

const getDefaultUpdateCircleDependencies = (): UpdateCircleDependencies => ({
    getCircleById,
    assertCircleWritesAllowed,
    recoverRepositoryPublication: recoverCircleRepositoryPublication,
    findCircleByHandle: (filter) => Circles.findOne(filter),
    updateCircleRecord: (filter, update) => Circles.updateOne(filter, update),
    upsertVbdCircles,
    getChatRoomByHandle,
    updateChatRoom,
});

export class CircleAboutContentConflictError extends Error {
    constructor() {
        super("About content changed since you opened this form. Copy your draft and reload the page before saving it again.");
    }
}

export const updateCircle = async (
    circle: Partial<Circle>,
    authenticatedUserDid: string,
    dependencies: UpdateCircleDependencies = getDefaultUpdateCircleDependencies(),
    expected?: string | null | { enabledModules: string[] | null },
): Promise<void> => {
    const { _id, ...circleWithoutId } = circle;
    if (!_id) {
        throw new Error("Circle ID is required for update");
    }

    // Fetch the existing circle to check ownership for user circles
    const existingCircle = await dependencies.getCircleById(_id);
    if (!existingCircle) {
        throw new Error("Circle not found");
    }
    assertGenericCircleUpdateDoesNotChangeVisibility(existingCircle, circleWithoutId);
    delete circleWithoutId.visibility;

    // Authorization check: If it's a user circle, ensure the authenticated user owns it
    if (existingCircle.circleType === "user") {
        if (!authenticatedUserDid || existingCircle.did !== authenticatedUserDid) {
            console.error(
                `Unauthorized attempt to update user circle. Circle DID: ${existingCircle.did}, Authenticated DID: ${authenticatedUserDid}`,
            );
            throw new Error("Unauthorized: Cannot update another user's circle profile.");
        }
        const handleWasSubmitted =
            Object.prototype.hasOwnProperty.call(circleWithoutId, "handle") && circleWithoutId.handle !== undefined;
        if (handleWasSubmitted) {
            assertCanonicalUserHandleChange(existingCircle.handle, circleWithoutId.handle);
        } else {
            delete circleWithoutId.handle;
        }

        // These fields are written only by trusted pending-registration flows.
        // Public profile editors can submit arbitrary FormData keys (including
        // dotted Mongo paths), so preserve the current values and reject attempts
        // to add, replace, or remove either marker through this shared update path.
        const protectedMetadataKeys = ["pendingRegistrationId", "pendingRegistrationFinalizationVersion"] as const;
        for (const key of protectedMetadataKeys) {
            delete (circleWithoutId as Record<string, unknown>)[`metadata.${key}`];
        }
        if (Object.prototype.hasOwnProperty.call(circleWithoutId, "metadata")) {
            const submittedMetadata = circleWithoutId.metadata;
            if (!submittedMetadata || typeof submittedMetadata !== "object" || Array.isArray(submittedMetadata)) {
                delete circleWithoutId.metadata;
            } else {
                const safeMetadata = { ...submittedMetadata } as Record<string, unknown>;
                const currentMetadata = existingCircle.metadata ?? {};
                for (const key of protectedMetadataKeys) {
                    if (Object.prototype.hasOwnProperty.call(currentMetadata, key)) {
                        safeMetadata[key] = currentMetadata[key];
                    } else {
                        delete safeMetadata[key];
                    }
                }
                circleWithoutId.metadata = safeMetadata;
            }
        }
    } else {
        await dependencies.assertCircleWritesAllowed(_id.toString());
    }
    // Note: For non-user circles, authorization is assumed to be handled by the calling action using isAuthorized()

    // Prevent critical fields from being overwritten
    delete circleWithoutId.did; // DID should never change
    delete circleWithoutId.email; // Email should likely be updated via a separate, dedicated process if needed
    delete circleWithoutId.circleType; // CircleType should not change after creation

    // Check for handle conflict if handle is being updated
    if (circleWithoutId.handle && circleWithoutId.handle !== existingCircle.handle) {
        const conflictingCircle = await dependencies.findCircleByHandle({
            handle: circleWithoutId.handle,
            _id: { $ne: new ObjectId(_id) }, // Exclude the current circle
        });
        if (conflictingCircle) {
            throw new Error(`Handle "${circleWithoutId.handle}" is already in use.`);
        }
    }

    // Proceed with the update
    const updateFilter: Record<string, unknown> = { _id: new ObjectId(_id) };
    const changesRepositoryAccess = Object.keys(circleWithoutId).some((key) =>
        ["accessRules", "userGroups", "enabledModules", "publishStatus", "visibility", "moderationStatus", "createdBy"]
            .includes(key.split(".")[0]),
    );
    if (changesRepositoryAccess) {
        await dependencies.recoverRepositoryPublication?.(_id.toString());
        Object.assign(updateFilter, repositoryPublicationIdle);
    }
    if (existingCircle.circleType !== "user") {
        updateFilter.$or = [{ moderationStatus: "active" }, { moderationStatus: { $exists: false } }];
    }
    const expectedModules = expected !== null && typeof expected === "object" ? expected : undefined;
    const expectedAboutContent = typeof expected === "string" || expected === null ? expected : undefined;
    if (expectedModules) {
        // Keep the publication guard and the module snapshot check in the same write.
        updateFilter.$expr = {
            $eq: [{ $ifNull: ["$enabledModules", null] }, { $literal: expectedModules.enabledModules }],
        };
    } else if (expectedAboutContent !== undefined) {
        // Compare with the value loaded by the editor in the same operation that writes the update.
        updateFilter.$expr =
            expectedAboutContent === null
                ? { $ne: [{ $type: "$content" }, "string"] }
                : { $eq: ["$content", { $literal: expectedAboutContent }] };
    }
    let result = await dependencies.updateCircleRecord(updateFilter, { $set: circleWithoutId });
    if (result.matchedCount === 0) {
        if (expectedModules) throw new Error("Module settings could not be saved. Reload the page and try again.");
        if (expectedAboutContent !== undefined) throw new CircleAboutContentConflictError();
        if (changesRepositoryAccess) throw new Error(REPOSITORY_PUBLICATION_BUSY);
        // This should theoretically not happen due to the getCircleById check above, but keep for safety
        throw new Error("Circle not found during update operation");
    }

    // update circle embedding
    let c = await dependencies.getCircleById(_id);
    try {
        await dependencies.upsertVbdCircles([c]);
    } catch (e) {
        console.error("Failed to upsert circle embedding", e);
    }

    // update circle chat room
    const membersChat = await dependencies.getChatRoomByHandle(_id.toString(), "members");
    if (membersChat) {
        await dependencies.updateChatRoom({
            _id: membersChat._id,
            name: circle.name, // keep chat name in sync
            picture: circle.picture, // keep chat avatar in sync
        });
    }
};

export const getCirclePath = async (circle: Partial<Circle>): Promise<string> => {
    let serverConfig = await getServerSettings();
    if (circle._id === serverConfig.defaultCircleId) {
        return "/";
    }
    return `/circles/${circle.handle}/`;
};

export const getCirclesBySearchQuery = async (query: string, limit: number = 10, circleType?: CircleType) => {
    const regex = new RegExp(query, "i"); // case-insensitive search
    const filter: any = { name: regex };
    if (circleType) {
        filter.circleType = circleType;
    }
    const circles = await Circles.find(filter, { projection: SAFE_CIRCLE_PROJECTION }).limit(limit).toArray();
    circles.forEach((circle: Circle) => {
        if (circle._id) {
            circle._id = circle._id.toString();
        }
    });
    return circles as Circle[];
};

export const getDiscoverableCirclesBySearchQuery = async (
    query: string,
    limit: number = 10,
    circleType?: CircleType,
    viewerDid?: string,
) => {
    const regex = new RegExp(query, "i");
    const searchFilter: Record<string, unknown> = { name: regex };
    if (circleType) searchFilter.circleType = circleType;
    const discoveryQuery = await getViewerCircleDiscoveryQuery(viewerDid);
    const circles = await Circles.find(
        { $and: [searchFilter, getPublishedCircleQuery(), discoveryQuery] },
        { projection: SAFE_CIRCLE_PROJECTION },
    )
        .limit(limit)
        .toArray();
    circles.forEach((circle: Circle) => {
        if (circle._id) circle._id = circle._id.toString();
    });
    return circles.map((circle) => sanitizeCircleDiscoveryResult(circle as Circle));
};

/**
 * Find a project by its shadow post ID (used for project comment notifications)
 */
export const findProjectByShadowPostId = async (postId: string): Promise<Circle | null> => {
    console.log("🔍 [DB] findProjectByShadowPostId query:", { postId });

    // Direct query for the project
    let query = { "metadata.commentPostId": postId, circleType: "project" as CircleType };

    let project = (await Circles.findOne(query, { projection: SAFE_CIRCLE_PROJECTION })) as Circle;

    if (project?._id) {
        project._id = project._id.toString();
        console.log("🔍 [DB] Found project for shadow post:", {
            postId,
            projectId: project._id,
            projectName: project.name,
        });
    } else {
        console.log("🔍 [DB] No project found for shadow post:", { postId });
    }

    return project || null;
};

type DeleteManyFilter = Record<string, unknown>;

export type DeleteCircleDependencies = {
    getCircle: (circleId: string) => Promise<Circle | null>;
    beginRepositoryDeletion: typeof beginRepositoryDeletion;
    deleteCircleDocument: (filter: { _id: ObjectId }) => Promise<{ deletedCount: number }>;
    deleteMembers: (filter: DeleteManyFilter) => Promise<unknown>;
    deleteMembershipRequests: (filter: DeleteManyFilter) => Promise<unknown>;
    findFeeds: (filter: DeleteManyFilter) => Promise<Array<{ _id: unknown }>>;
    deleteFeeds: (filter: DeleteManyFilter) => Promise<unknown>;
    deletePosts: (filter: DeleteManyFilter) => Promise<unknown>;
    deleteChatRooms: (filter: DeleteManyFilter) => Promise<unknown>;
    vectorCleanup?: Parameters<typeof deleteCircleAfterPublicVectorPurge>[2];
};

const beginRepositoryDeletion = (circleId: string) => beginRepositoryCircleDeletion(circleId, {
    documents: RepositoryDocuments,
    categories: RepositoryCategories,
    media: PrivateMediaCollection,
    quota: createRepositoryQuotaStore(RepositoryQuotas, RepositoryDocuments, PrivateMediaCollection),
});

const getDeleteCircleDependencies = (): DeleteCircleDependencies => ({
    getCircle: (circleId) => getCircleById(circleId),
    beginRepositoryDeletion,
    deleteCircleDocument: (filter) => Circles.deleteOne(filter),
    deleteMembers: (filter) => Members.deleteMany(filter),
    deleteMembershipRequests: (filter) => MembershipRequests.deleteMany(filter),
    findFeeds: (filter) => Feeds.find(filter).toArray(),
    deleteFeeds: (filter) => Feeds.deleteMany(filter),
    deletePosts: (filter) => Posts.deleteMany(filter),
    deleteChatRooms: (filter) => ChatRooms.deleteMany(filter),
});

/**
 * Delete a circle and all associated data
 * @param circleId The ID of the circle to delete
 */
export const deleteCircle = async (
    circleId: string,
    dependencies: DeleteCircleDependencies = getDeleteCircleDependencies(),
): Promise<void> => {
    console.log("🗑️ [DB] Deleting circle:", circleId);

    // Get the circle to be deleted
    const circle = await dependencies.getCircle(circleId);
    if (!circle) {
        throw new Error("Circle not found");
    }

    const repositoryDeletion = await dependencies.beginRepositoryDeletion(circleId);
    let deleteStarted = false;
    try {
        if (!(await repositoryDeletion.enter())) {
            throw new Error("Circle deletion was cancelled or replaced before it started.");
        }
        const result = await deleteCircleAfterPublicVectorPurge(
            circleId,
            () => {
                deleteStarted = true;
                return dependencies.deleteCircleDocument({ _id: new ObjectId(circleId) });
            },
            dependencies.vectorCleanup,
        );
        if (result.deletedCount === 0) throw new Error("Failed to delete circle");
    } catch (error) {
        // Only acknowledge this worker's exit while it has issued no Circle deletion.
        // Other started workers and uncertain Mongo outcomes keep upload admission closed.
        if (!deleteStarted) await repositoryDeletion.abandon();
        throw error;
    }

    // Delete all members of the circle
    await dependencies.deleteMembers({ circleId: circleId });

    // Delete all membership requests for the circle
    await dependencies.deleteMembershipRequests({ circleId: circleId });

    // Delete all feeds associated with the circle
    const feeds = await dependencies.findFeeds({ circleId: circleId });
    const feedIds = feeds.map((feed) => String(feed._id));

    await dependencies.deleteFeeds({ circleId: circleId });

    for (const feedId of feedIds) {
        await dependencies.deletePosts({ feedId: feedId });
    }

    // Delete all chat rooms associated with the circle
    await dependencies.deleteChatRooms({ circleId: circleId });

    // If the circle is a user, delete the user files
    if (circle.circleType === "user" && circle.did) {
        try {
            const userDir = path.join(USERS_DIR, circle.did);
            if (fs.existsSync(userDir)) {
                fs.rmSync(userDir, { recursive: true, force: true });
                console.log("🗑️ [FS] User directory deleted:", userDir);
            }
        } catch (error) {
            console.error("Error deleting user files:", error);
        }
    }

    console.log("🗑️ [DB] Circle deleted successfully:", circleId);
};

export type DeleteNewlyCreatedCircleDependencies = DeleteCircleDependencies & {
    findChatRooms: (filter: DeleteManyFilter, options: { projection: { _id: 1 } }) => Promise<Array<{ _id: unknown }>>;
    deleteChatRoomMembers: (filter: DeleteManyFilter) => Promise<unknown>;
};

const getDeleteNewlyCreatedCircleDependencies = (): DeleteNewlyCreatedCircleDependencies => ({
    ...getDeleteCircleDependencies(),
    findChatRooms: (filter, options) => ChatRooms.find(filter, options).toArray(),
    deleteChatRoomMembers: (filter) => ChatRoomMembers.deleteMany(filter),
});

/** Complete compensation for artifacts createCircle can generate before creator membership exists. */
export const deleteNewlyCreatedCircle = async (
    circleId: string,
    dependencies: DeleteNewlyCreatedCircleDependencies = getDeleteNewlyCreatedCircleDependencies(),
): Promise<void> => {
    const chatRoomIds = (await dependencies.findChatRooms({ circleId }, { projection: { _id: 1 } })).map((room) =>
        room._id!.toString(),
    );
    await deleteCircle(circleId, dependencies);
    if (chatRoomIds.length > 0) {
        await dependencies.deleteChatRoomMembers({ chatRoomId: { $in: chatRoomIds } });
    }
};

/**
 * Ensures a specific module is enabled on a user's own circle.
 * @param circleId The ID of the user's circle.
 * @param moduleHandle The handle of the module to enable.
 * @param currentUserDid The DID of the currently authenticated user.
 * @returns True if the module was enabled or already enabled, false otherwise.
 */
export const ensureModuleIsEnabledOnCircle = async (
    circleId: string,
    moduleHandle: string,
    currentUserDid: string,
): Promise<boolean> => {
    try {
        const circle = await getCircleById(circleId);

        if (!circle) {
            console.warn(`[ensureModuleIsEnabledOnCircle] Circle not found: ${circleId}`);
            return false;
        }

        // This function is intended only for user circles (user profiles)
        if (circle.circleType !== "user") {
            console.log(
                `[ensureModuleIsEnabledOnCircle] Skipping module enablement for non-user circle: ${circleId}, type: ${circle.circleType}`,
            );
            return true; // Not an error, but no action taken for non-user circles
        }

        // Verify the currentUserDid matches the circle's owner DID
        if (circle.did !== currentUserDid) {
            console.error(
                `[ensureModuleIsEnabledOnCircle] Unauthorized attempt to enable module. User DID ${currentUserDid} does not own circle ${circleId} (owner DID: ${circle.did})`,
            );
            return false;
        }

        const currentEnabledModules = circle.enabledModules || [];
        if (currentEnabledModules.includes(moduleHandle)) {
            console.log(
                `[ensureModuleIsEnabledOnCircle] Module ${moduleHandle} already enabled for circle ${circleId}`,
            );
            return true;
        }

        const newEnabledModules = [...currentEnabledModules, moduleHandle];
        await updateCircle({ _id: circleId, enabledModules: newEnabledModules }, currentUserDid);
        console.log(`[ensureModuleIsEnabledOnCircle] Module ${moduleHandle} enabled for circle ${circleId}`);
        return true;
    } catch (error) {
        console.error(
            `[ensureModuleIsEnabledOnCircle] Error enabling module ${moduleHandle} for circle ${circleId}:`,
            error,
        );
        return false;
    }
};
