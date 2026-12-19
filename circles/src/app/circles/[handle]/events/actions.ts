// events/actions.ts
"use server";

import { revalidatePath } from "next/cache";
import { parseEventSubmitStage, type EventHostCircleOption } from "@/lib/event-publish-capability";
import { z } from "zod";
import { boundedSafeParse, inspectFormDataBounds } from "@/lib/security/bounded-input";
import { validateRecipientInput } from "@/lib/security/recipient-input";
import { ObjectId } from "mongodb";
import {
    Feeds,
    Events,
    EventInvitations,
    EventRsvps,
    EventOccurrences,
    EventOccurrenceInvitations,
    EventOccurrenceRsvps,
    Members,
    Comments,
    Posts,
} from "@/lib/data/db";
import { createDefaultFeed, createPost, deletePost, getFeedByHandle, updatePost } from "@/lib/data/feed";
import {
    Circle,
    Media,
    mediaSchema,
    locationSchema,
    didSchema,
    Event as EventModel,
    EventDisplay,
    EventOccurrenceRsvp,
    EventStage,
    CircleType,
    eventVisibilitySchema,
    Post,
    TaskDisplay,
    postSchema,
} from "@/models/models";
import {
    getCircleByHandle,
    ensureModuleIsEnabledOnCircle,
    getDiscoverableCirclesBySearchQuery,
} from "@/lib/data/circle";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { getUserByDid, getUserPrivate, getPrivateUserByDid, updateUser, getUserByHandle } from "@/lib/data/user";
import { FileInfo as StorageFileInfo, isFile } from "@/lib/data/storage";
import { deleteCircleOwnedMedia, saveCircleOwnedFile } from "@/lib/data/circle-media-storage";
import { features } from "@/lib/data/constants";
import { canParticipate, getParticipationRequiredMessage } from "@/lib/profile-completion";

// Data layer
import {
    getEventsByCircleId,
    getEventById,
    createEvent as createEventDb,
    updateEvent as updateEventDb,
    deleteEvent as deleteEventDb,
    changeEventStage as changeEventStageDb,
    canManageEvent,
    normalizeEventHostCircleIds,
} from "@/lib/data/event";
import { getCirclesByDids, getCirclesByIds } from "@/lib/data/circle";
import { upsertRsvp, cancelRsvp, listAttendees } from "@/lib/data/eventRsvp";
import { listAttendeesWithDetails } from "@/lib/data/eventRsvp";
import {
    notifyEventSubmittedForReview,
    notifyEventApproved,
    notifyEventStatusChanged,
} from "@/lib/data/eventNotifications";
import { inviteUsersToEvent } from "@/lib/data/event";
import {
    emailNewEventInvitation,
    insertEventInvitation,
    listPendingEventInvitations,
} from "@/lib/data/event-invitations";
import { resolveFeedActionViewerDid } from "@/lib/data/post-access-policy";
import {
    addEventCommentWithDependencies,
    assertEventHostCirclesWritable,
    getReadableEventCommentDtos,
} from "@/lib/data/event-alternate-comment-policy";
import { resolveReadablePostContext } from "@/lib/data/post-access-policy";
import { createCommentForAuthorizedPost } from "@/lib/data/discussion-comment-create";
import { prepareAuthoredComment } from "@/lib/data/comment-write-policy";
import { sanitizeCommentMentions } from "@/lib/data/comment-mention-policy";
import { toCommentDto } from "@/lib/data/comment-dto";
import {
    buildEventInternalPreviewUrl,
    buildEventNoticeboardPostData,
} from "@/lib/event-noticeboard-post-policy";
import { Comment } from "@/models/models";
import { getTasksByEventId } from "@/lib/data/task";
import {
    EXTERNAL_EVENT_INVITE_ERRORS,
    getExternalEventInviteProfileError,
    resolveExternalEventInviteHandle,
} from "@/lib/event-external-invite";
import { notifyEventInvitation, notifyEventOccurrenceInvitation } from "@/lib/data/notifications";
import { cancelEventOccurrence } from "@/lib/data/eventOccurrence";
import { upsertEventOccurrenceRsvp } from "@/lib/data/eventOccurrenceRsvp";
import {
    formatEventOccurrenceId,
    isGeneratedEventOccurrence,
    isValidEventOccurrenceKey,
    parseEventOccurrenceId,
} from "@/lib/event-occurrence";
import { listGuestInvitees, sendGuestInvitations } from "@/lib/data/event-guest-invitations";
import type { EventGuestInviteeRow } from "@/lib/event-guest-invitation";
import { upsertEventOccurrenceInvitation } from "@/lib/data/eventOccurrenceInvitation";
import {
    getEffectiveEventOccurrenceParticipants,
    mergeEventOccurrenceInvitees,
} from "@/lib/event-occurrence-invitation";
import { assertCircleWritesAllowed } from "@/lib/data/circle-lifecycle-policy";
import {
    EVENT_HOSTS_UNAVAILABLE,
    withWritableEventHostsForCreate,
    withWritableEventHostsForStageTransition,
    withWritableEventHostsForUpdate,
} from "@/lib/data/event-host-write-policy";
import { ensureCanonicalEventShadow } from "@/lib/data/event-shadow-orchestration";
import { parseEventHostCircleIds, uniqueEventHostIds } from "@/lib/data/event-host-input";
import { deleteEventMediaWithFailurePropagation, orchestrateEventUpdate } from "@/lib/data/event-update-orchestration";
import { orchestrateEventNoticeboardCleanup } from "@/lib/data/event-noticeboard-cleanup-orchestration";
import {
    orchestrateEventDestructiveLifecycle,
    type EventDestructiveLifecycleResult,
} from "@/lib/data/event-destructive-lifecycle-orchestration";
import { evaluateEventDeletionEligibility, eventDeletionBlockedMessage } from "@/lib/data/event-deletion-policy";
import { executePreparedEventDeletionCleanup, prepareEventDeletionCleanup } from "@/lib/data/event-deletion-cleanup";
import {
    EVENT_NOTICEBOARD_UNAVAILABLE_MESSAGE,
    createOrReuseEventNoticeboardPost,
    hasEventNoticeboardAnnouncement,
    hasStoredEventNoticeboardReferences,
    shouldOrchestrateEventNoticeboardUpdate,
} from "@/lib/data/event-noticeboard-binding-orchestration";
import { getMember } from "@/lib/data/member";
import {
    getEligibleCircleMemberEventInviteCandidates,
    getEligibleEventInviteCandidates,
} from "@/lib/data/event-invite-candidates";
import type { EventInviteCandidateDto } from "@/lib/event-invite-candidate";
import {
    hasEventInviteCandidateAuthority,
    resolveEventInviteCandidateAccess,
    type EventInviteCandidateAccessDependencies,
} from "@/lib/event-invite-candidate-policy";

// ----- Types -----

type GetEventsActionResult = {
    events: EventDisplay[];
};

type InviteeProfile = Pick<EventInviteCandidateDto, "did" | "name" | "handle" | "picture">;

type EventSaveResult = {
    success: boolean;
    message?: string;
    eventId?: string;
    searchIndexWarning?: boolean;
    noticeboardSyncFailed?: boolean;
};

type GetInvitedUsersActionResult = {
    success: boolean;
    users: (InviteeProfile & { response?: "pending" | "going" | "interested" | "cancelled" })[];
    guests: EventGuestInviteeRow[];
};

export type EventOccurrenceInviteeRow = {
    user: Circle;
    scope: "series" | "occurrence";
    response: "pending" | "going" | "interested" | "not_attending";
    message?: string;
    sentAt?: Date;
    updatedAt?: Date;
};

type GetInviteCandidatesActionResult = {
    candidates: EventInviteCandidateDto[];
    canBulkInviteCircleMembers: boolean;
    circleMemberCount: number;
};

type GetCircleMemberInviteCandidatesActionResult = {
    candidates: EventInviteCandidateDto[];
    count: number;
    success: boolean;
    message?: string;
};

type ResolveExternalEventInviteActionResult = {
    success: boolean;
    message?: string;
    user?: InviteeProfile;
};

type GetCirclesBySearchQueryActionResult = {
    circles: Circle[];
};

type GetEventHostCirclesActionResult = {
    circles: EventHostCircleOption[];
};

type GetTasksByEventActionResult = {
    tasks: TaskDisplay[];
};

type HideCancelledEventResult = {
    success: boolean;
    message?: string;
};

// ----- Zod Schemas -----

const createEventSchema = z.object({
    title: z.string().trim().min(1, "Title is required").max(200, "Title is too long"),
    description: z.string().min(1, "Description is required").max(100_000, "Description is too long"),
    images: z.array(z.any()).max(20, "Add at most 20 images").optional(),
    location: z
        .string()
        .max(100_000, "Location data is too large")
        .optional()
        .refine(
            (val) => {
                if (!val) return true;
                try {
                    locationSchema.parse(JSON.parse(val));
                    return true;
                } catch {
                    return false;
                }
            },
            { message: "Invalid location data format" },
        ),
    userGroups: z.array(z.string().max(80)).max(500).optional(),
    isVirtual: z.string().optional(), // "on" / "true" / undefined
    isHybrid: z.string().optional(),
    virtualUrl: z.string().url().optional().or(z.literal("")).optional(),
    startAt: z.string().min(1, "Start date/time is required"),
    endAt: z.string().min(1, "End date/time is required"),
    allDay: z.string().optional(), // "on" / undefined
    categories: z.array(z.string().max(80)).max(100).optional(),
    causes: z.array(z.string().max(80)).max(100).optional(),
    capacity: z.string().optional(), // parse to number
    visibility: eventVisibilitySchema.optional(),
    hostCircleIds: z.array(z.string().max(128)).max(500).optional(),
    recurrence: z
        .string()
        .max(10_000, "Recurrence data is too large")
        .optional()
        .refine(
            (val) => {
                if (!val) return true;
                try {
                    const parsed = JSON.parse(val);
                    return parsed.frequency && ["daily", "weekly", "monthly", "yearly"].includes(parsed.frequency);
                } catch {
                    return false;
                }
            },
            { message: "Invalid recurrence format" },
        ),
});

const updateEventSchema = createEventSchema;

// ----- Helpers -----

function parseBool(val?: string): boolean | undefined {
    if (!val) return undefined;
    const v = (val || "").toLowerCase();
    return v === "true" || v === "on" ? true : v === "false" ? false : true;
}

function parseDate(val: string): Date {
    const d = new Date(val);
    if (isNaN(d.getTime())) {
        throw new Error(`Invalid date: ${val}`);
    }
    return d;
}

function normalizeRecurrenceEndDate(endDate?: Date): Date | undefined {
    if (!endDate) return undefined;
    if (
        endDate.getUTCHours() === 0 &&
        endDate.getUTCMinutes() === 0 &&
        endDate.getUTCSeconds() === 0 &&
        endDate.getUTCMilliseconds() === 0
    ) {
        const normalized = new Date(endDate);
        normalized.setUTCHours(23, 59, 59, 999);
        return normalized;
    }
    return endDate;
}

const shouldPublishToNoticeboard = (formData: FormData) => formData.get("publishToNoticeboard") === "true";

const uniqueStrings = uniqueEventHostIds;
const parseHostCircleIds = parseEventHostCircleIds;

const getHostCirclesByIds = async (hostCircleIds: string[]) => {
    const hostCircles = await getCirclesByIds(hostCircleIds.filter((id) => ObjectId.isValid(id)));
    const hostCircleById = new Map(hostCircles.map((hostCircle) => [hostCircle._id?.toString(), hostCircle]));
    return hostCircleIds
        .map((hostCircleId) => hostCircleById.get(hostCircleId))
        .filter((hostCircle): hostCircle is Circle => Boolean(hostCircle?._id));
};

const validateHostCirclePermissions = async (
    userDid: string,
    hostCircleIds: string[],
    requestedStage: "draft" | "review" | "open" | "preserve",
    existingEvent?: EventDisplay,
): Promise<{ success: true; hostCircleIds: string[]; hostCircles: Circle[] } | { success: false; message: string }> => {
    try {
        const withHosts = existingEvent ? withWritableEventHostsForUpdate : withWritableEventHostsForCreate;
        return await withHosts(
            { circleId: existingEvent?.circleId ?? hostCircleIds[0], hostCircleIds },
            userDid,
            async (resolvedHosts) => {
                const { hostCircles } = resolvedHosts;
                const canonicalHostCircleIds = resolvedHosts.hostCircleIds;

                const isExistingAuthor = existingEvent?.createdBy === userDid;
                const existingHostCircleIds = existingEvent ? normalizeEventHostCircleIds(existingEvent) : [];
                const checks = await Promise.all(
                    hostCircles.map(async (hostCircle) => {
                        const hostCircleId = hostCircle._id!.toString();
                        const canCreate = await isAuthorized(userDid, hostCircleId, features.events.create);
                        const canReview = await isAuthorized(userDid, hostCircleId, features.events.review);
                        const canModerate = await isAuthorized(userDid, hostCircleId, features.events.moderate);
                        const canManage = canReview || canModerate;
                        return {
                            canHost: existingEvent
                                ? isExistingAuthor && existingHostCircleIds.includes(hostCircleId)
                                    ? true
                                    : canCreate || canManage
                                : canCreate,
                            canPublish: requestedStage !== "open" || canManage,
                        };
                    }),
                );

                if (checks.some((check) => !check.canHost)) {
                    return {
                        success: false as const,
                        message: "Not authorized to host events in one or more selected circles",
                    };
                }
                if (checks.some((check) => !check.canPublish)) {
                    return {
                        success: false as const,
                        message: "Not authorized to publish events in one or more selected circles",
                    };
                }

                return { success: true as const, hostCircleIds: canonicalHostCircleIds, hostCircles };
            },
        );
    } catch {
        return { success: false, message: EVENT_HOSTS_UNAVAILABLE };
    }
};

const isRouteCircleEventHost = (circleId: string, event: Pick<EventModel, "circleId" | "hostCircleIds">) =>
    normalizeEventHostCircleIds(event).includes(circleId);

const hasEventHostManagementPermission = async (
    userDid: string,
    event: Pick<EventModel, "circleId" | "hostCircleIds">,
) => {
    const checks = await Promise.all(
        normalizeEventHostCircleIds(event).map(async (hostCircleId) => {
            const canReview = await isAuthorized(userDid, hostCircleId, features.events.review);
            if (canReview) {
                return true;
            }
            return isAuthorized(userDid, hostCircleId, features.events.moderate);
        }),
    );
    return checks.some(Boolean);
};

const revalidateEventHostPaths = (hostCircles: Circle[], eventId?: string) => {
    for (const hostCircle of hostCircles) {
        const handle = hostCircle.handle;
        if (!handle) continue;
        revalidatePath(`/circles/${handle}/events`);
        revalidatePath(`/circles/${handle}/feed`);
        if (eventId) {
            revalidatePath(`/circles/${handle}/events/${eventId}`);
        }
    }
};

async function resolveEventOccurrenceRsvpTarget(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
    userDid: string,
) {
    if (!ObjectId.isValid(seriesId)) return { success: false as const, message: "Invalid recurring event" };
    if (!isValidEventOccurrenceKey(occurrenceKey)) return { success: false as const, message: "Invalid occurrence" };

    const circle = await getCircleByHandle(circleHandle);
    if (!circle) return { success: false as const, message: "Circle not found" };
    if (!(await isAuthorized(userDid, circle._id as string, features.events.rsvp))) {
        return { success: false as const, message: "Not authorized to RSVP" };
    }

    const originalStartAt = new Date(occurrenceKey);
    const occurrenceId = formatEventOccurrenceId(seriesId, originalStartAt);
    const event = await getEventById(occurrenceId, userDid);
    if (!event?.isRecurringInstance) return { success: false as const, message: "Event occurrence not found" };
    if (event.stage === "cancelled") return { success: false as const, message: "This event is cancelled" };
    if (!isRouteCircleEventHost(circle._id!.toString(), event)) {
        return { success: false as const, message: "This event is not hosted by this circle" };
    }

    if (event.isOccurrenceCancelled) {
        return { success: false as const, message: "This occurrence is cancelled" };
    }

    return {
        success: true as const,
        event,
        occurrenceId,
    };
}

const parseRequestedStage = (formData: FormData): "draft" | "review" | "open" | "preserve" => {
    return parseEventSubmitStage(formData.get("submitStage"));
};

const getEligibleInviteCandidatesForCircle = async (
    circle: Circle,
    inviterDid: string,
    query?: string,
    limit: number = 100,
): Promise<EventInviteCandidateDto[]> =>
    getEligibleEventInviteCandidates({
        circleId: circle._id!.toString(),
        isUserCircle: circle.circleType === "user",
        inviterDid,
        query,
        limit,
    });

const getEligibleCircleMemberInviteCandidates = async (
    circle: Circle,
    inviterDid: string,
): Promise<EventInviteCandidateDto[]> => {
    if (circle.circleType === "user") {
        return [];
    }

    return getEligibleCircleMemberEventInviteCandidates(circle._id!.toString(), inviterDid);
};

const eventInviteCandidateAccessDependencies: EventInviteCandidateAccessDependencies = {
    getAuthenticatedUserDid,
    getRouteCircle: getCircleByHandle,
    getEvent: getEventById,
    getHostCircle: async (circleId) => (await getCirclesByIds([circleId]))[0] ?? null,
    getMembership: getMember,
    isFeatureAuthorized: isAuthorized,
    assertHostCirclesWritable: assertEventHostCirclesWritable,
};

const resolveEventInviteCandidateTarget = (circleHandle: string, eventId: string) =>
    resolveEventInviteCandidateAccess(circleHandle, eventId, eventInviteCandidateAccessDependencies);
const upsertEventNoticeboardPost = async ({
    circle,
    circleHandle,
    event,
    noticeboardPostId,
}: {
    circle: Circle;
    circleHandle: string;
    event: Pick<EventModel, "_id" | "title" | "description" | "createdBy">;
    noticeboardPostId?: string;
}): Promise<string | null> => {
    if (!circle._id || !event._id) {
        return null;
    }

    let feed = await getFeedByHandle(circle._id.toString(), "default");
    if (!feed) {
        feed = await createDefaultFeed(circle._id.toString());
    }
    if (!feed?._id) {
        throw new Error("Noticeboard feed not found.");
    }

    const eventId = new ObjectId(event._id.toString()).toHexString();
    const postData = buildEventNoticeboardPostData({
        event: { ...event, _id: eventId },
        feedId: feed._id.toString(),
        internalPreviewUrl: buildEventInternalPreviewUrl(circleHandle, eventId),
    });
    if (!postData) return null;

    const updateNoticeboardPost = async (postId: string) => {
        await updatePost({
            _id: postId,
            title: postData.title,
            content: postData.content,
            editedAt: new Date(),
            userGroups: postData.userGroups,
            postType: postData.postType,
            internalPreviewType: postData.internalPreviewType,
            internalPreviewId: postData.internalPreviewId,
            internalPreviewUrl: postData.internalPreviewUrl,
            parentItemType: postData.parentItemType,
            parentItemId: postData.parentItemId,
        });
    };
    if (noticeboardPostId) {
        await updateNoticeboardPost(noticeboardPostId);
        return noticeboardPostId;
    }

    return createOrReuseEventNoticeboardPost({
        eventId,
        circleId: circle._id.toString(),
        feed,
        findPost: (id) => Posts.findOne({ _id: id }),
        createPost: async (id) =>
            createPost(await postSchema.parseAsync({ ...postData, _id: id, createdAt: new Date(), editedAt: undefined })),
        updatePost: updateNoticeboardPost,
    });
};

const writeEventNoticeboardBacklinks = async (eventId: string, map: Record<string, string>, primaryPostId?: string) => {
    if (!primaryPostId && Object.keys(map).length > 0) {
        throw new Error("Event Noticeboard backlinks are missing the primary host.");
    }
    const result = await Events.updateOne(
        { _id: new ObjectId(eventId) },
        primaryPostId
            ? { $set: { noticeboardPostIdsByCircleId: map, noticeboardPostId: primaryPostId } }
            : { $unset: { noticeboardPostId: "", noticeboardPostIdsByCircleId: "" } },
    );
    if (!result.acknowledged || result.matchedCount !== 1) {
        throw new Error("Event Noticeboard backlinks could not be saved.");
    }
};

const upsertEventNoticeboardPosts = async ({
    hostCircles,
    event,
}: {
    hostCircles: Circle[];
    event: Pick<
        EventModel,
        | "_id"
        | "title"
        | "description"
        | "createdBy"
        | "circleId"
        | "noticeboardPostId"
        | "noticeboardPostIdsByCircleId"
    >;
}) => {
    const nextPostIdsByCircleId = { ...(event.noticeboardPostIdsByCircleId || {}) };

    for (const hostCircle of hostCircles) {
        if (!hostCircle._id || !hostCircle.handle) continue;
        const hostCircleId = hostCircle._id.toString();
        const existingPostId =
            nextPostIdsByCircleId[hostCircleId] ||
            (hostCircleId === event.circleId ? event.noticeboardPostId : undefined);
        const noticeboardPostId = await upsertEventNoticeboardPost({
            circle: hostCircle,
            circleHandle: hostCircle.handle,
            event,
            noticeboardPostId: existingPostId,
        });
        if (noticeboardPostId) {
            nextPostIdsByCircleId[hostCircleId] = noticeboardPostId;
        }
    }

    return {
        noticeboardPostIdsByCircleId: nextPostIdsByCircleId,
        noticeboardPostId: nextPostIdsByCircleId[event.circleId],
    };
};

const cleanupEventNoticeboardPosts = async (
    event: Pick<
        EventModel,
        "_id" | "circleId" | "hostCircleIds" | "noticeboardPostId" | "noticeboardPostIdsByCircleId"
    >,
) =>
    orchestrateEventNoticeboardCleanup({
        eventId: event._id,
        primaryCircleId: event.circleId,
        existingHostCircleIds: event.hostCircleIds,
        noticeboardPostId: event.noticeboardPostId,
        noticeboardPostIdsByCircleId: event.noticeboardPostIdsByCircleId,
        findPostById: async (id) => Posts.findOne({ _id: id }),
        findFeedById: async (id) => Feeds.findOne({ _id: id }),
        deleteValidatedPost: (postId) => deletePost(postId),
    });

const eventDestructiveLifecycleFailureMessage = (result: EventDestructiveLifecycleResult): string => {
    if (result.status === "noticeboard-unavailable") return EVENT_NOTICEBOARD_UNAVAILABLE_MESSAGE;
    if (result.status === "noticeboard-cleanup-failed") {
        return result.destructiveEffectsPossible
            ? "Event could not complete Noticeboard cleanup; some Noticeboard posts may already have been removed."
            : "Event could not complete Noticeboard cleanup.";
    }
    if (result.status === "post-cleanup-operation-failed") {
        if (result.sourceMutationPossible) {
            return "Event operation did not complete cleanly; Noticeboard posts may already have been removed and some Event changes may already have been applied.";
        }
        if (result.destructiveEffectsPossible) {
            return "Noticeboard cleanup completed, but the Event operation did not complete.";
        }
    }
    return "Event operation did not complete.";
};

// ----- Actions -----

/**
 * Get list of events for a circle (optionally filtered by range)
 */
export async function getEventsAction(
    circleHandle: string,
    params?: { from?: string; to?: string },
    includeCreated?: boolean,
    includeParticipating?: boolean,
): Promise<GetEventsActionResult> {
    const defaultResult: GetEventsActionResult = { events: [] };

    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return defaultResult;

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return defaultResult;

        const canView = await isAuthorized(userDid, circle._id as string, features.events.view);
        if (!canView) return defaultResult;

        const range =
            params && (params.from || params.to)
                ? {
                      from: params.from ? parseDate(params.from) : undefined,
                      to: params.to ? parseDate(params.to) : undefined,
                  }
                : undefined;

        const events = await getEventsByCircleId(
            circle._id!.toString(),
            userDid,
            range,
            includeCreated,
            includeParticipating,
        );
        return { events };
    } catch (error) {
        console.error("Error in getEventsAction:", error);
        return defaultResult;
    }
}

export async function getPendingEventInvitationsAction() {
    const userDid = await getAuthenticatedUserDid();
    return userDid ? listPendingEventInvitations(userDid) : [];
}

/**
 * Get single event by id
 */
export async function getEventAction(circleHandle: string, eventId: string): Promise<EventDisplay | null> {
    return getEventActionWithDependencies(circleHandle, eventId, {
        authenticate: getAuthenticatedUserDid,
        findCircle: getCircleByHandle,
        authorizeView: (userDid, circleId) => isAuthorized(userDid, circleId, features.events.view),
        findEvent: getEventById,
    });
}

export type GetEventActionDependencies = {
    authenticate: () => Promise<string | undefined>;
    findCircle: typeof getCircleByHandle;
    authorizeView: (userDid: string, circleId: string) => Promise<boolean>;
    findEvent: (eventId: string, userDid: string) => Promise<EventDisplay | null>;
};

export async function getEventActionWithDependencies(
    circleHandle: string,
    eventId: string,
    dependencies: GetEventActionDependencies,
): Promise<EventDisplay | null> {
    try {
        const userDid = await dependencies.authenticate();
        if (!userDid) return null;

        const circle = await dependencies.findCircle(circleHandle);
        if (!circle) return null;

        const canView = await dependencies.authorizeView(userDid, circle._id as string);
        if (!canView) return null;

        const event = await dependencies.findEvent(eventId, userDid);
        if (event && !isRouteCircleEventHost(circle._id!.toString(), event)) {
            return null;
        }
        return event;
    } catch (error) {
        console.error("Error in getEventAction:", error);
        return null;
    }
}

export async function getEventHostCirclesAction(): Promise<GetEventHostCirclesActionResult> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { circles: [] };

        const user = await getUserPrivate(userDid);
        if (!user) return { circles: [] };

        const memberships = await Members.find({ userDid }, { projection: { circleId: 1 } }).toArray();
        const memberCircles = await getCirclesByIds(
            memberships
                .map((membership) => membership.circleId)
                .filter((circleId): circleId is string => Boolean(circleId && circleId !== String(user._id))),
        );
        const candidateCircles = [user as Circle, ...memberCircles].filter(
            (circle, index, circles) =>
                circles.findIndex((candidate) => String(candidate._id) === String(circle._id)) === index,
        );

        const capabilities = await Promise.all(
            candidateCircles.map(async (candidateCircle) => {
                if (!candidateCircle._id || !candidateCircle.handle) {
                    return { canCreateEvents: false, canPublishEvents: false };
                }
                const circleId = candidateCircle._id.toString();
                const [canCreate, canReview, canModerate] = await Promise.all([
                    isAuthorized(userDid, circleId, features.events.create),
                    isAuthorized(userDid, circleId, features.events.review),
                    isAuthorized(userDid, circleId, features.events.moderate),
                ]);
                return {
                    canCreateEvents: canCreate,
                    canPublishEvents: canReview || canModerate,
                };
            }),
        );

        const circles = candidateCircles
            .map((circle, index) => ({ circle, capability: capabilities[index] }))
            .filter(({ capability }) => capability.canCreateEvents)
            .map(({ circle, capability }) => ({
                ...circle,
                canCreateEvents: capability.canCreateEvents,
                canPublishEvents: capability.canPublishEvents,
            }))
            .sort((a, b) => (a.name || a.handle || "").localeCompare(b.name || b.handle || ""));

        return { circles: JSON.parse(JSON.stringify(circles)) };
    } catch (error) {
        console.error("Error in getEventHostCirclesAction:", error);
        return { circles: [] };
    }
}

/**
 * Get tasks linked to an event
 */
export async function getTasksByEventAction(
    circleHandle: string,
    eventId: string,
): Promise<GetTasksByEventActionResult> {
    const defaultResult: GetTasksByEventActionResult = { tasks: [] };

    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return defaultResult;

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return defaultResult;

        // Require permission to view events (mirrors event detail access)
        const canViewEvents = await isAuthorized(userDid, circle._id as string, features.events.view);
        if (!canViewEvents) return defaultResult;

        const tasks = await getTasksByEventId(eventId, circle._id!.toString());
        return { tasks };
    } catch (error) {
        console.error("Error in getTasksByEventAction:", error);
        return defaultResult;
    }
}

function localMeetingChoice(form: FormData, isVirtual?: boolean, isHybrid?: boolean) {
    if (process.env.NODE_ENV !== "development" || process.env.KAMOONI_MAP_MEETING !== "site" ||
        !["http://localhost:3213", "http://localhost:3214"].includes(process.env.CIRCLES_URL ?? "")) return {};
    const online = isVirtual || isHybrid;
    const kamooniMeeting = !!online && form.get("kamooniMeeting") === "on";
    return {
        kamooniMeeting,
        allowMeetingGuests: kamooniMeeting && form.get("visibility") === "public" && form.get("allowMeetingGuests") === "on",
        ...((kamooniMeeting || !online) && { virtualUrl: undefined }),
        ...(isVirtual && !isHybrid && { location: undefined }),
    };
}

/**
 * Create event
 */
export async function createEventAction(
    circleHandle: string,
    formData: FormData,
): Promise<EventSaveResult> {
    try {
        const inputBounds = inspectFormDataBounds(formData);
        if (inputBounds) return { success: false, message: `Invalid input: ${inputBounds.message}` };
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const user = await getUserPrivate(userDid);
        if (!user) return { success: false, message: "User not found" };
        if (!canParticipate(user)) {
            return { success: false, message: getParticipationRequiredMessage("create events") };
        }

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const validated = boundedSafeParse(createEventSchema, {
            title: formData.get("title"),
            description: formData.get("description"),
            images: formData.getAll("images"),
            location: formData.get("location") ?? undefined,
            userGroups: formData.getAll("userGroups"),
            isVirtual: (formData.get("isVirtual") as string) ?? undefined,
            isHybrid: (formData.get("isHybrid") as string) ?? undefined,
            virtualUrl: (formData.get("virtualUrl") as string) ?? undefined,
            startAt: (formData.get("startAt") as string) ?? "",
            endAt: (formData.get("endAt") as string) ?? "",
            allDay: (formData.get("allDay") as string) ?? undefined,
            categories: formData.getAll("categories"),
            causes: formData.getAll("causes"),
            capacity: (formData.get("capacity") as string) ?? undefined,
            visibility: (formData.get("visibility") as string) ?? undefined,
            hostCircleIds: parseHostCircleIds(formData, circle._id!.toString()),
            recurrence: (formData.get("recurrence") as string) ?? undefined,
        });
        if (!validated.success) {
            return {
                success: false,
                message: `Invalid input: ${validated.error.issues.map((e) => e.message).join(", ")}`,
            };
        }
        const data = validated.data;
        const requestedStage = parseRequestedStage(formData);
        const hostCircleIds = uniqueStrings([circle._id!.toString(), ...(data.hostCircleIds || [])]);
        const hostValidation = await validateHostCirclePermissions(userDid, hostCircleIds, requestedStage);
        if (!hostValidation.success) {
            return { success: false, message: hostValidation.message };
        }
        const canonicalHostCircleIds = hostValidation.hostCircleIds;
        const hostCircles = hostValidation.hostCircles;
        const canPublish =
            (await isAuthorized(userDid, circle._id as string, features.events.review)) ||
            (await isAuthorized(userDid, circle._id as string, features.events.moderate));

        // Parse primitives
        const startAt = parseDate(data.startAt);
        const endAt = parseDate(data.endAt);
        const allDay = parseBool(data.allDay) ?? false;
        const isVirtual = parseBool(data.isVirtual);
        const isHybrid = parseBool(data.isHybrid);
        const virtualUrl = (data.virtualUrl || "").trim() || undefined;
        const capacity =
            typeof data.capacity === "string" && data.capacity.trim().length > 0 ? Number(data.capacity) : undefined;

        let locationData: EventModel["location"] = undefined;
        if (data.location) {
            locationData = JSON.parse(data.location);
        }

        let recurrenceData: EventModel["recurrence"] = undefined;
        if (data.recurrence) {
            recurrenceData = JSON.parse(data.recurrence);
            if (recurrenceData?.endDate) {
                recurrenceData.endDate = normalizeRecurrenceEndDate(new Date(recurrenceData.endDate));
            }
        }

        // Handle images
        const imageFiles = (data.images || []).filter(isFile);
        let uploadedImages: Media[] = [];
        if (imageFiles.length > 0) {
            const uploadPromises = imageFiles.map(async (file) => {
                const prefix = `event_image_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
                return await saveCircleOwnedFile({
                    actorDid: userDid,
                    ownerCircle: circle,
                    file,
                    fileName: prefix,
                    overwrite: true,
                    resourceType: "event",
                });
            });
            const uploadResults = await Promise.all(uploadPromises);
            uploadedImages = uploadResults.map(
                (result: StorageFileInfo): Media => ({
                    name: result.originalName || "Uploaded Image",
                    type: imageFiles.find((f) => f.name === result.originalName)?.type || "application/octet-stream",
                    fileInfo: {
                        url: result.url,
                        fileName: result.fileName,
                        originalName: result.originalName,
                    },
                }),
            );
        }

        // Build event payload
        const newEvent: Omit<EventModel, "_id" | "commentPostId"> = {
            circleId: circle._id!.toString(),
            hostCircleIds: canonicalHostCircleIds,
            createdBy: userDid,
            createdAt: new Date(),
            updatedAt: new Date(),
            title: data.title,
            description: data.description,
            images: uploadedImages,
            location: locationData,
            stage: requestedStage === "open" && canPublish ? "open" : requestedStage === "review" ? "review" : "draft",
            userGroups: data.userGroups || [],
            isVirtual,
            virtualUrl,
            isHybrid,
            ...localMeetingChoice(formData, isVirtual, isHybrid),
            startAt,
            endAt,
            allDay,
            categories: (data.categories as string[])?.filter(Boolean),
            causes: (data.causes as string[])?.filter(Boolean),
            capacity,
            visibility: (data.visibility as any) ?? "public",
            recurrence: recurrenceData,
        };

        // Create in DB (will also create shadow post if feed exists)
        let searchIndexWarning = false;
        const created = await createEventDb(newEvent, user, () => {
            searchIndexWarning = true;
        });

        // Ensure module enabled on user's own circle
        try {
            if (circle.circleType === "user" && circle.did === userDid) {
                await ensureModuleIsEnabledOnCircle(circle._id as string, "events", userDid);
            }
        } catch (err) {
            console.error("Failed to ensure events module is enabled on user circle:", err);
        }

        if (created.stage === "review") {
            // Preserve the existing review model: notify reviewers of the primary host circle only.
            await notifyEventSubmittedForReview(
                { _id: created._id!, title: created.title, circleId: created.circleId },
                user,
            );
        }

        if (shouldPublishToNoticeboard(formData) && created.stage === "open") {
            try {
                const noticeboardPostIds = await upsertEventNoticeboardPosts({
                    hostCircles,
                    event: created,
                });
                await writeEventNoticeboardBacklinks(
                    created._id!.toString(),
                    noticeboardPostIds.noticeboardPostIdsByCircleId,
                    noticeboardPostIds.noticeboardPostId,
                );
            } catch (error) {
                console.error("Failed to create linked noticeboard post for event:", error);
                return {
                    success: true,
                    message: "Event created, but Noticeboard synchronization did not complete.",
                    eventId: created._id?.toString(),
                    searchIndexWarning,
                    noticeboardSyncFailed: true,
                };
            }
        }

        revalidateEventHostPaths(hostCircles, created._id?.toString());

        return {
            success: true,
            message:
                created.stage === "open"
                    ? "Event published successfully"
                    : created.stage === "review"
                      ? "Event submitted for review"
                      : "Event saved as draft",
            eventId: created._id?.toString(),
            searchIndexWarning,
        };
    } catch (error) {
        console.error("Error creating event:", error);
        return { success: false, message: "Failed to create event" };
    }
}

/**
 * Update event
 */
export async function updateEventAction(
    circleHandle: string,
    eventId: string,
    formData: FormData,
): Promise<EventSaveResult> {
    try {
        const inputBounds = inspectFormDataBounds(formData);
        if (inputBounds) return { success: false, message: `Invalid input: ${inputBounds.message}` };
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const event = await getEventById(eventId, userDid);
        if (!event) return { success: false, message: "Event not found" };
        if (!isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "This event is not hosted by this circle" };
        }

        const canEdit = await canManageEvent(userDid, event);
        if (!canEdit) return { success: false, message: "Not authorized to update this event" };

        const validated = boundedSafeParse(updateEventSchema, {
            title: formData.get("title"),
            description: formData.get("description"),
            images: formData.getAll("images"),
            location: formData.get("location") ?? undefined,
            userGroups: formData.getAll("userGroups"),
            isVirtual: (formData.get("isVirtual") as string) ?? undefined,
            isHybrid: (formData.get("isHybrid") as string) ?? undefined,
            virtualUrl: (formData.get("virtualUrl") as string) ?? undefined,
            startAt: (formData.get("startAt") as string) ?? event.startAt?.toString() ?? "",
            endAt: (formData.get("endAt") as string) ?? event.endAt?.toString() ?? "",
            allDay: (formData.get("allDay") as string) ?? undefined,
            categories: formData.getAll("categories"),
            causes: formData.getAll("causes"),
            capacity: (formData.get("capacity") as string) ?? undefined,
            visibility: (formData.get("visibility") as string) ?? undefined,
            hostCircleIds:
                formData.getAll("hostCircleIds").length > 0
                    ? parseHostCircleIds(formData, event.circleId)
                    : normalizeEventHostCircleIds(event),
            recurrence: (formData.get("recurrence") as string) ?? undefined,
        });
        if (!validated.success) {
            return {
                success: false,
                message: `Invalid input: ${validated.error.issues.map((e) => e.message).join(", ")}`,
            };
        }
        const data = validated.data;
        const requestedStage = parseRequestedStage(formData);
        const requestedHostCircleIds = uniqueStrings([
            event.circleId,
            ...(data.hostCircleIds || normalizeEventHostCircleIds(event)),
        ]);
        const hostValidation = await validateHostCirclePermissions(
            userDid,
            requestedHostCircleIds,
            requestedStage,
            event,
        );
        if (!hostValidation.success) {
            return { success: false, message: hostValidation.message };
        }
        const hostCircleIds = hostValidation.hostCircleIds;
        const hostCircles = hostValidation.hostCircles;

        let locationData: EventModel["location"] = event.location;
        if (data.location) {
            try {
                locationData = JSON.parse(data.location);
            } catch {
                /* already validated */
            }
        }

        let recurrenceData: EventModel["recurrence"] | null = event.recurrence ?? undefined;
        const rawRecurrence = formData.get("recurrence") as string | null;
        console.log(`[updateEventAction] Event ${eventId} - Raw Recurrence:`, rawRecurrence);

        if (rawRecurrence && rawRecurrence.trim() !== "") {
            try {
                recurrenceData = JSON.parse(rawRecurrence);
                if (recurrenceData?.endDate) {
                    recurrenceData.endDate = normalizeRecurrenceEndDate(new Date(recurrenceData.endDate));
                }
            } catch (e) {
                console.error("[updateEventAction] Failed to parse recurrence:", e);
            }
        } else if (rawRecurrence === "") {
            console.log("[updateEventAction] Clearing recurrence");
            recurrenceData = null; // Explicitly clear
        }

        // Reconcile images
        const existingImages = event.images || [];
        const submittedImageEntries = data.images || [];
        const newFiles = submittedImageEntries.filter(isFile);
        const existingMediaJsonStrings = submittedImageEntries.filter((e): e is string => typeof e === "string");

        let parsedExistingMedia: Media[] = [];
        try {
            parsedExistingMedia = existingMediaJsonStrings.map((s) => JSON.parse(s));
        } catch {
            return { success: false, message: "Failed to process existing image data." };
        }

        const remainingExistingUrls = new Set(parsedExistingMedia.map((m) => m?.fileInfo?.url));
        const toDelete = existingImages.filter((img) => !remainingExistingUrls.has(img.fileInfo.url));
        const uploadEventMedia = async (): Promise<Media[]> => {
            const results = await Promise.all(
                newFiles.map((file) => {
                    const prefix = `event_image_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
                    return saveCircleOwnedFile({
                        actorDid: userDid,
                        ownerCircle: circle,
                        file,
                        fileName: prefix,
                        overwrite: true,
                        resourceType: "event",
                        resourceId: eventId,
                    });
                }),
            );
            return results.map(
                (r: StorageFileInfo): Media => ({
                    name: r.originalName || "Uploaded Image",
                    type: newFiles.find((f) => f.name === r.originalName)?.type || "application/octet-stream",
                    fileInfo: { url: r.url, fileName: r.fileName, originalName: r.originalName },
                }),
            );
        };
        const deleteOldEventMedia = async () => {
            await deleteEventMediaWithFailurePropagation(
                toDelete.map((img) => img.fileInfo.url),
                (url) => deleteCircleOwnedMedia({ url, expectedCircleId: event.circleId }),
            );
        };

        const startAt = data.startAt ? parseDate(data.startAt) : event.startAt;
        const endAt = data.endAt ? parseDate(data.endAt) : event.endAt;

        const nextStage = requestedStage === "preserve" ? event.stage : requestedStage === "open" ? "open" : "draft";

        const updateData: Partial<EventModel> = {
            title: data.title,
            description: data.description,
            location: locationData,
            userGroups: data.userGroups || event.userGroups,
            isVirtual: parseBool(data.isVirtual),
            isHybrid: parseBool(data.isHybrid),
            virtualUrl: (data.virtualUrl || "").trim() || undefined,
            ...localMeetingChoice(formData, parseBool(data.isVirtual), parseBool(data.isHybrid)),
            allDay: parseBool(data.allDay) ?? event.allDay,
            startAt,
            endAt,
            categories: (data.categories as string[])?.filter(Boolean),
            causes: (data.causes as string[])?.filter(Boolean),
            capacity:
                typeof data.capacity === "string" && data.capacity.trim().length > 0
                    ? Number(data.capacity)
                    : undefined,
            visibility: (data.visibility as any) ?? event.visibility,
            hostCircleIds,
            recurrence: recurrenceData as any,
            stage: nextStage,
            updatedAt: new Date(),
        };

        const user = await getUserByDid(userDid);
        if (!user) return { success: false, message: "User not found" };

        let searchIndexWarning = false;
        const saveEvent = (uploaded: Media[]) =>
            updateEventDb(eventId, { ...updateData, images: [...parsedExistingMedia, ...uploaded] }, user, () => {
                searchIndexWarning = true;
            });

        const noticeboardPublicationRequested = shouldPublishToNoticeboard(formData);
        const hasStoredNoticeboardState = hasStoredEventNoticeboardReferences(event);
        const hasUnlinkedAnnouncement =
            updateData.stage !== "draft" && !noticeboardPublicationRequested && !hasStoredNoticeboardState
                ? await hasEventNoticeboardAnnouncement({
                      eventId,
                      primaryCircleId: event.circleId,
                      hostCircleIds: event.hostCircleIds,
                      findPostById: async (id) => Posts.findOne({ _id: id }, { projection: { _id: 1 } }),
                  })
                : false;
        const shouldOrchestrateNoticeboardUpdate = shouldOrchestrateEventNoticeboardUpdate({
            publicationRequested: noticeboardPublicationRequested,
            hasStoredNoticeboardState,
            hasUnlinkedAnnouncement,
        });

        if (updateData.stage === "draft") {
            const lifecycle = await orchestrateEventDestructiveLifecycle({
                cleanupNoticeboards: () => cleanupEventNoticeboardPosts(event),
                prepare: async () => {
                    const uploaded = await uploadEventMedia();
                    await deleteOldEventMedia();
                    return uploaded;
                },
                mutateSource: (uploaded) => saveEvent(uploaded || []),
                clearBacklinks: hasStoredNoticeboardState
                    ? async () => {
                          await Events.updateOne(
                              { _id: new ObjectId(eventId) },
                              { $unset: { noticeboardPostId: "", noticeboardPostIdsByCircleId: "" } },
                          );
                      }
                    : undefined,
                revalidate: () => revalidateEventHostPaths(hostCircles, eventId),
            });
            if (lifecycle.status !== "success") {
                if (lifecycle.status === "noticeboard-cleanup-failed") {
                    console.error("Event draft Noticeboard cleanup failed:", lifecycle.cleanup.error);
                } else if (lifecycle.status === "post-cleanup-operation-failed") {
                    console.error("Event draft operation failed after Noticeboard cleanup:", lifecycle.error);
                }
                return { success: false, message: eventDestructiveLifecycleFailureMessage(lifecycle) };
            }
            return { success: true, message: "Event saved as draft", searchIndexWarning };
        } else if (shouldOrchestrateNoticeboardUpdate) {
            const hostCircleById = new Map(hostCircles.map((hostCircle) => [hostCircle._id!.toString(), hostCircle]));
            const result = await orchestrateEventUpdate({
                eventId,
                primaryCircleId: event.circleId,
                existingHostCircleIds: event.hostCircleIds,
                requestedHostCircleIds: hostCircleIds,
                noticeboardPostId: event.noticeboardPostId,
                noticeboardPostIdsByCircleId: event.noticeboardPostIdsByCircleId,
                shouldSynchronizeNoticeboard: true,
                noticeboardPublicationRequested,
                findPostById: async (id) => Posts.findOne({ _id: id }),
                findFeedById: async (id) => Feeds.findOne({ _id: id }),
                uploadMedia: uploadEventMedia,
                deleteOldMedia: deleteOldEventMedia,
                updateEvent: saveEvent,
                synchronizeHost: async (hostCircleId, binding) => {
                    const hostCircle = hostCircleById.get(hostCircleId);
                    if (!hostCircle?.handle) throw new Error("Authorized Event host unavailable.");
                    return upsertEventNoticeboardPost({
                        circle: hostCircle,
                        circleHandle: hostCircle.handle,
                        event: { ...event, ...updateData, _id: eventId, createdBy: event.createdBy },
                        noticeboardPostId: binding?.postId,
                    });
                },
                deleteValidatedPost: (postId) => deletePost(postId),
                writeNoticeboardBacklinks: (map, primaryPostId) =>
                    writeEventNoticeboardBacklinks(eventId, map, primaryPostId),
                revalidate: () => revalidateEventHostPaths(hostCircles, eventId),
            });
            if (result.status === "noticeboard-unavailable") {
                return { success: false, message: EVENT_NOTICEBOARD_UNAVAILABLE_MESSAGE };
            }
            if (result.status === "event-update-failed") {
                return {
                    success: false,
                    message:
                        "Event operation did not complete cleanly; Noticeboard posts may already have been removed and some Event changes may already have been applied.",
                };
            }
            if (result.status === "noticeboard-cleanup-failed") {
                console.error("Event Noticeboard cleanup failed:", result.error);
                return {
                    success: false,
                    message: result.partial
                        ? "Event could not complete Noticeboard cleanup; some Noticeboard posts may already have been removed."
                        : "Event could not complete Noticeboard cleanup.",
                };
            }
            if (result.status === "post-cleanup-operation-failed") {
                console.error("Event operation failed after Noticeboard cleanup:", result.error);
                return {
                    success: false,
                    message: result.sourceMutationPossible
                        ? "Event operation did not complete cleanly; Noticeboard posts may already have been removed and some Event changes may already have been applied."
                        : result.cleanupPerformed
                          ? "Noticeboard cleanup completed, but the Event operation did not complete."
                          : "Event operation did not complete.",
                };
            }
            if (result.status === "noticeboard-sync-failed") {
                console.error("Failed to synchronize linked noticeboard posts for event:", result.error);
                return {
                    success: true,
                    message: result.cleanupPerformed
                        ? "Event updated after Noticeboard cleanup, but Noticeboard synchronization did not complete; some Noticeboard posts may already have been removed or updated."
                        : "Event updated, but Noticeboard synchronization did not complete; some Noticeboard posts may already have been updated.",
                    searchIndexWarning,
                    noticeboardSyncFailed: true,
                };
            }
            return { success: true, message: "Event published successfully", searchIndexWarning };
        } else {
            const uploaded = await uploadEventMedia();
            await deleteOldEventMedia();
            const success = await saveEvent(uploaded);
            if (!success) return { success: false, message: "Failed to update event" };
        }

        revalidateEventHostPaths(hostCircles, eventId);
        return {
            success: true,
            message: updateData.stage === "open" ? "Event published successfully" : "Event saved as draft",
            searchIndexWarning,
        };
    } catch (error) {
        console.error("Error updating event:", error);
        return { success: false, message: "Failed to update event" };
    }
}

/**
 * Delete event
 */
export async function deleteEventAction(
    circleHandle: string,
    eventId: string,
): Promise<{ success: boolean; message?: string; cleanupComplete?: boolean }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const event = await getEventById(eventId, userDid);
        if (!event) return { success: false, message: "Event not found" };
        const canonicalEventId = event.seriesId || event._id?.toString();
        if (!canonicalEventId || !ObjectId.isValid(canonicalEventId)) {
            return { success: false, message: "Event not found" };
        }
        await assertEventHostCirclesWritable(event);
        if (!isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "This event is not hosted by this circle" };
        }

        if (!(await canManageEvent(userDid, event))) {
            return { success: false, message: "Not authorized to delete this event" };
        }

        const eligibility = await evaluateEventDeletionEligibility(canonicalEventId, event.invitations, event.stage);
        if (!eligibility.allowed) {
            return { success: false, message: eventDeletionBlockedMessage };
        }

        let prepared;
        try {
            prepared = await prepareEventDeletionCleanup({ ...event, _id: canonicalEventId });
        } catch (error) {
            console.error("Event deletion cleanup validation failed:", error);
            return {
                success: false,
                message: "The event could not be deleted because linked discussion content could not be verified.",
            };
        }

        const hostCircles = await getHostCirclesByIds(normalizeEventHostCircleIds(event));
        const lifecycle = await orchestrateEventDestructiveLifecycle({
            cleanupNoticeboards: () => cleanupEventNoticeboardPosts({ ...event, _id: canonicalEventId }),
            mutateSource: () => deleteEventDb(canonicalEventId),
            afterSourceMutation: () => executePreparedEventDeletionCleanup(prepared),
            revalidate: () => {
                revalidateEventHostPaths(hostCircles, canonicalEventId);
                if (eventId !== canonicalEventId) revalidateEventHostPaths(hostCircles, eventId);
            },
        });
        if (lifecycle.status === "partial-success") {
            console.error("Event deleted but linked discussion cleanup failed:", lifecycle.error);
            return {
                success: true,
                cleanupComplete: false,
                message: "Event deleted, but linked discussion content could not be fully cleaned up.",
            };
        }
        if (
            lifecycle.status === "post-cleanup-operation-failed" &&
            lifecycle.sourceMutationCompleted &&
            lifecycle.phase === "revalidate"
        ) {
            return {
                success: true,
                cleanupComplete: false,
                message: "Event deleted, but event pages could not be fully refreshed.",
            };
        }
        if (lifecycle.status !== "success") {
            if (lifecycle.status === "noticeboard-cleanup-failed") {
                console.error("Event delete Noticeboard cleanup failed:", lifecycle.cleanup.error);
            } else if (lifecycle.status === "post-cleanup-operation-failed") {
                console.error("Event delete operation failed after Noticeboard cleanup:", lifecycle.error);
            }
            return { success: false, message: eventDestructiveLifecycleFailureMessage(lifecycle) };
        }
        return { success: true, cleanupComplete: true, message: "Event deleted successfully" };
    } catch (error) {
        console.error("Error deleting event:", error);
        return { success: false, message: "Failed to delete event" };
    }
}

/**
 * Cancel one generated occurrence without changing the recurring series.
 */
export async function cancelEventOccurrenceAction(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        if (!ObjectId.isValid(seriesId)) {
            return { success: false, message: "Invalid recurring event" };
        }
        if (!isValidEventOccurrenceKey(occurrenceKey)) {
            return { success: false, message: "Invalid occurrence" };
        }

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const event = await getEventById(seriesId, userDid);
        if (!event) return { success: false, message: "Event not found" };
        await assertEventHostCirclesWritable(event);
        if (!event.recurrence) {
            return { success: false, message: "This event is not recurring" };
        }
        if (!isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "This event is not hosted by this circle" };
        }
        if (!(await canManageEvent(userDid, event))) {
            return { success: false, message: "Not authorized to cancel this occurrence" };
        }

        const originalStartAt = new Date(occurrenceKey);
        if (!isGeneratedEventOccurrence({ startAt: event.startAt, recurrence: event.recurrence }, originalStartAt)) {
            return { success: false, message: "This occurrence is not part of the recurring series" };
        }

        const success = await cancelEventOccurrence(seriesId, occurrenceKey);
        if (!success) return { success: false, message: "Failed to cancel occurrence" };

        const occurrenceId = formatEventOccurrenceId(seriesId, originalStartAt);
        const hostCircles = await getHostCirclesByIds(normalizeEventHostCircleIds(event));
        revalidateEventHostPaths(hostCircles, occurrenceId);

        return { success: true, message: "Occurrence cancelled" };
    } catch (error) {
        console.error("Error cancelling event occurrence:", error);
        return { success: false, message: "Failed to cancel occurrence" };
    }
}

/**
 * Change event stage
 */
export async function changeEventStageAction(
    circleHandle: string,
    eventId: string,
    newStage: EventStage,
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const event = await getEventById(eventId, userDid);
        if (!event) return { success: false, message: "Event not found" };
        const canonicalEventId = event.seriesId || event._id?.toString();
        if (!canonicalEventId || !ObjectId.isValid(canonicalEventId)) {
            return { success: false, message: "Event not found" };
        }
        if (!isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "This event is not hosted by this circle" };
        }

        const currentStage = event.stage;
        let allowed = false;

        let resolvedHosts;
        try {
            resolvedHosts = await withWritableEventHostsForStageTransition(event, userDid, async (hosts) => hosts);
        } catch {
            return { success: false, message: EVENT_HOSTS_UNAVAILABLE };
        }
        const hostCircleIds = resolvedHosts.hostCircleIds;
        const hostCircles = resolvedHosts.hostCircles;
        const isAuthor = userDid === event.createdBy;
        const canHostManage = await hasEventHostManagementPermission(userDid, event);

        if (canHostManage) {
            allowed = true;
        } else if (currentStage === "draft" && newStage === "review") {
            // Author can submit for review; reviewers can also move directly to review if needed
            allowed = isAuthor;
        } else if (
            (currentStage === "review" || currentStage === "open" || currentStage === "cancelled") &&
            newStage === "draft"
        ) {
            allowed = isAuthor;
        } else if ((currentStage === "draft" || currentStage === "review") && newStage === "open") {
            // Reviewers can open directly from draft, or after review
            allowed = canHostManage;
        } else if (currentStage === "open" && newStage === "cancelled") {
            // allow review or moderate to cancel
            allowed = canHostManage;
        }

        if (!allowed) {
            return { success: false, message: `Not authorized to move event from ${currentStage} to ${newStage}` };
        }

        let success = false;
        let lifecycleRevalidated = false;
        if (newStage === "draft") {
            const lifecycle = await orchestrateEventDestructiveLifecycle({
                cleanupNoticeboards: () => cleanupEventNoticeboardPosts({ ...event, _id: canonicalEventId }),
                mutateSource: () => changeEventStageDb(canonicalEventId, newStage),
                clearBacklinks: hasStoredEventNoticeboardReferences(event)
                    ? async () => {
                          await Events.updateOne(
                              { _id: new ObjectId(canonicalEventId) },
                              { $unset: { noticeboardPostId: "", noticeboardPostIdsByCircleId: "" } },
                          );
                      }
                    : undefined,
                revalidate: () => {
                    revalidateEventHostPaths(hostCircles, canonicalEventId);
                    if (eventId !== canonicalEventId) revalidateEventHostPaths(hostCircles, eventId);
                },
            });
            if (lifecycle.status !== "success") {
                if (lifecycle.status === "noticeboard-cleanup-failed") {
                    console.error("Event stage Noticeboard cleanup failed:", lifecycle.cleanup.error);
                } else if (lifecycle.status === "post-cleanup-operation-failed") {
                    console.error("Event stage operation failed after Noticeboard cleanup:", lifecycle.error);
                }
                return { success: false, message: eventDestructiveLifecycleFailureMessage(lifecycle) };
            }
            success = true;
            lifecycleRevalidated = true;
        }

        if (newStage !== "draft") {
            success = await changeEventStageDb(canonicalEventId, newStage);
            if (!success) return { success: false, message: "Failed to change event stage" };
        }

        // Send notifications based on transition
        try {
            const actor = await getUserByDid(userDid);
            if (actor) {
                if (currentStage === "draft" && newStage === "review") {
                    await notifyEventSubmittedForReview(
                        { _id: canonicalEventId, title: event.title, circleId: event.circleId },
                        actor,
                    );
                } else if ((currentStage === "draft" || currentStage === "review") && newStage === "open") {
                    await notifyEventApproved(
                        {
                            _id: canonicalEventId,
                            title: event.title,
                            circleId: event.circleId,
                            createdBy: event.createdBy,
                        },
                        actor,
                    );
                } else {
                    await notifyEventStatusChanged(
                        {
                            _id: canonicalEventId,
                            title: event.title,
                            circleId: event.circleId,
                            createdBy: event.createdBy,
                            stage: newStage,
                        },
                        actor,
                        currentStage,
                    );
                }
            }
        } catch (notifyErr) {
            console.error("Error sending event stage change notifications:", notifyErr);
        }

        if (!lifecycleRevalidated) {
            revalidateEventHostPaths(hostCircles, canonicalEventId);
            if (eventId !== canonicalEventId) revalidateEventHostPaths(hostCircles, eventId);
        }

        return {
            success: true,
            message:
                newStage === "draft"
                    ? "Event reverted to draft"
                    : newStage === "open"
                      ? "Event published"
                      : `Event stage changed to ${newStage}`,
        };
    } catch (error) {
        console.error("Error changing event stage:", error);
        return { success: false, message: "Failed to change event stage" };
    }
}

/**
 * RSVP - going / interested / waitlist
 */
export async function rsvpEventOccurrenceAction(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
    status: "going" | "interested",
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const user = await getUserPrivate(userDid);
        if (!user) return { success: false, message: "User not found" };
        if (!canParticipate(user)) {
            return { success: false, message: getParticipationRequiredMessage("RSVP to events") };
        }

        const target = await resolveEventOccurrenceRsvpTarget(circleHandle, seriesId, occurrenceKey, userDid);
        if (!target.success) return target;

        const ok = await upsertEventOccurrenceRsvp(seriesId, occurrenceKey, userDid, status);
        if (!ok) return { success: false, message: "Failed to RSVP" };

        const hostCircles = await getHostCirclesByIds(normalizeEventHostCircleIds(target.event));
        revalidateEventHostPaths(hostCircles, target.occurrenceId);
        return { success: true, message: "RSVP updated for this meeting" };
    } catch (error) {
        console.error("Error RSVPing to event occurrence:", error);
        return { success: false, message: "Failed to RSVP" };
    }
}

export async function cancelEventOccurrenceRsvpAction(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const target = await resolveEventOccurrenceRsvpTarget(circleHandle, seriesId, occurrenceKey, userDid);
        if (!target.success) return target;

        // "none" is an explicit tombstone so a legacy series RSVP does not reappear as a fallback.
        const ok = await upsertEventOccurrenceRsvp(seriesId, occurrenceKey, userDid, "none");
        if (!ok) return { success: false, message: "Failed to cancel RSVP" };

        const hostCircles = await getHostCirclesByIds(normalizeEventHostCircleIds(target.event));
        revalidateEventHostPaths(hostCircles, target.occurrenceId);
        return { success: true, message: "RSVP removed from this meeting" };
    } catch (error) {
        console.error("Error cancelling event occurrence RSVP:", error);
        return { success: false, message: "Failed to cancel RSVP" };
    }
}

export async function rsvpEventAction(
    circleHandle: string,
    eventId: string,
    status: "going" | "interested" | "waitlist",
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const user = await getUserPrivate(userDid);
        if (!user) return { success: false, message: "User not found" };
        if (!canParticipate(user)) {
            return { success: false, message: getParticipationRequiredMessage("RSVP to events") };
        }

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const canRsvp = await isAuthorized(userDid, circle._id as string, features.events.rsvp);
        if (!canRsvp) return { success: false, message: "Not authorized to RSVP" };

        const event = await getEventById(eventId, userDid);
        if (!event || !isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "Event not found" };
        }

        const ok = await upsertRsvp(eventId, circle._id!.toString(), userDid, status);
        if (!ok) return { success: false, message: "Failed to RSVP" };

        revalidatePath(`/circles/${circleHandle}/events`);
        revalidatePath(`/circles/${circleHandle}/events/${eventId}`);
        return { success: true, message: "RSVP updated" };
    } catch (error) {
        console.error("Error RSVPing:", error);
        return { success: false, message: "Failed to RSVP" };
    }
}

/**
 * Cancel RSVP
 */
export async function cancelRsvpAction(
    circleHandle: string,
    eventId: string,
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const canRsvp = await isAuthorized(userDid, circle._id as string, features.events.rsvp);
        if (!canRsvp) return { success: false, message: "Not authorized to RSVP" };

        const event = await getEventById(eventId, userDid);
        if (!event || !isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "Event not found" };
        }

        const declineInvitation = event.stage === "open" && !event.isRecurringInstance && !!event.userInvitationStatus;
        const ok = declineInvitation
            ? await upsertRsvp(String(event._id), circle._id!.toString(), userDid, "cancelled", undefined, false)
            : await cancelRsvp(eventId, userDid);
        if (!ok) return { success: false, message: "Failed to cancel RSVP" };

        revalidatePath(`/circles/${circleHandle}/events`);
        revalidatePath(`/circles/${circleHandle}/events/${eventId}`);
        return { success: true, message: declineInvitation ? "Invitation declined" : "RSVP cancelled" };
    } catch (error) {
        console.error("Error cancelling RSVP:", error);
        return { success: false, message: "Failed to cancel RSVP" };
    }
}

/**
 * Ensure shadow post exists for comments on an event (fallback).
 * Note: createEvent in data layer already attempts this. This is a utility for idempotency.
 */
export async function ensureShadowPostForEventAction(eventId: string): Promise<string | null> {
    try {
        const userDid = await getAuthenticatedUserDid();
        return userDid ? await ensureCanonicalEventShadow(eventId, userDid) : null;
    } catch (error) {
        console.error(`Error in ensureShadowPostForEventAction for event ${eventId}:`, error);
        return null;
    }
}

async function resolveManageableEventOccurrenceInvitationTarget(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
    actorDid: string,
) {
    if (!ObjectId.isValid(seriesId)) return { success: false as const, message: "Invalid recurring event" };
    if (!isValidEventOccurrenceKey(occurrenceKey)) {
        return { success: false as const, message: "Invalid occurrence" };
    }

    const circle = await getCircleByHandle(circleHandle);
    if (!circle) return { success: false as const, message: "Circle not found" };

    const event = await Events.findOne({ _id: new ObjectId(seriesId) });
    if (!event) return { success: false as const, message: "Event not found" };
    if (!event.recurrence) return { success: false as const, message: "This event is not recurring" };
    if (event.stage === "cancelled") return { success: false as const, message: "This event is cancelled" };
    if (!isRouteCircleEventHost(circle._id!.toString(), event)) {
        return { success: false as const, message: "This event is not hosted by this circle" };
    }
    if (!(await canManageEvent(actorDid, event))) {
        return { success: false as const, message: "Not authorized to invite users to this event" };
    }

    const occurrenceStart = new Date(occurrenceKey);
    if (!isGeneratedEventOccurrence({ startAt: event.startAt, recurrence: event.recurrence }, occurrenceStart)) {
        return { success: false as const, message: "This occurrence is not part of the recurring series" };
    }
    const occurrence = await EventOccurrences.findOne({ seriesId, occurrenceKey });
    if (occurrence?.status === "cancelled") {
        return { success: false as const, message: "This occurrence is cancelled" };
    }

    const duration = new Date(event.endAt).getTime() - new Date(event.startAt).getTime();
    return {
        success: true as const,
        circle,
        event,
        occurrenceStart,
        occurrenceEnd: new Date(occurrenceKey + duration),
        occurrenceId: formatEventOccurrenceId(seriesId, occurrenceStart),
    };
}

type EventOccurrenceSeriesParticipantCandidateCounts = {
    effectiveParticipants: number;
    added: number;
    alreadySelected: number;
    existingOccurrenceInviteesSelectedForUpdate: number;
    notAttending: number;
    ineligibleOrUnavailable: number;
};

type EventOccurrenceParticipantCandidate = EventInviteCandidateDto & {
    effectiveOccurrenceRsvpStatus: "going" | "interested";
};

export async function getEventOccurrenceSeriesParticipantCandidatesAction(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
): Promise<{
    success: boolean;
    candidates: EventOccurrenceParticipantCandidate[];
    counts: EventOccurrenceSeriesParticipantCandidateCounts;
    message?: string;
}> {
    const emptyCounts: EventOccurrenceSeriesParticipantCandidateCounts = {
        effectiveParticipants: 0,
        added: 0,
        alreadySelected: 0,
        existingOccurrenceInviteesSelectedForUpdate: 0,
        notAttending: 0,
        ineligibleOrUnavailable: 0,
    };
    const deniedResult = { success: false as const, candidates: [], counts: emptyCounts };
    try {
        const actorDid = await getAuthenticatedUserDid();
        if (!actorDid) return deniedResult;

        const target = await resolveManageableEventOccurrenceInvitationTarget(
            circleHandle,
            seriesId,
            occurrenceKey,
            actorDid,
        );
        if (!target.success || target.event.stage !== "open") return deniedResult;
        if (!(await hasEventInviteCandidateAuthority(actorDid, target.event, eventInviteCandidateAccessDependencies))) {
            return deniedResult;
        }
        await assertEventHostCirclesWritable(target.event);

        const [exactOccurrenceRsvps, legacySeriesRsvps, existingInvitations, eligibleCandidates] = await Promise.all([
            EventOccurrenceRsvps.find({ seriesId, occurrenceKey })
                .project<Pick<EventOccurrenceRsvp, "userDid" | "status">>({ userDid: 1, status: 1, _id: 0 })
                .toArray(),
            EventRsvps.find({
                eventId: seriesId,
                status: { $in: ["going", "interested"] },
            })
                .project({ userDid: 1, status: 1, _id: 0 })
                .toArray(),
            EventOccurrenceInvitations.find({
                seriesId,
                occurrenceKey,
            })
                .project({ userDid: 1, _id: 0 })
                .toArray(),
            getEligibleInviteCandidatesForCircle(target.circle, actorDid, undefined, Number.MAX_SAFE_INTEGER),
        ]);

        const effective = getEffectiveEventOccurrenceParticipants(
            exactOccurrenceRsvps,
            legacySeriesRsvps as { userDid: string; status: "going" | "interested" }[],
            actorDid,
        );
        const existingInvitationDids = new Set(existingInvitations.map((invitation) => invitation.userDid));
        const eligibleByDid = new Map(
            eligibleCandidates.filter((candidate) => candidate.did).map((candidate) => [candidate.did!, candidate]),
        );

        const candidates: EventOccurrenceParticipantCandidate[] = [];
        let ineligibleOrUnavailable = 0;
        let existingOccurrenceInviteesSelectedForUpdate = 0;
        for (const participantDid of effective.statusByDid.keys()) {
            const candidate = eligibleByDid.get(participantDid);
            if (!candidate) {
                ineligibleOrUnavailable++;
                continue;
            }
            candidates.push({
                ...candidate,
                effectiveOccurrenceRsvpStatus: effective.statusByDid.get(participantDid)!,
            });
            if (existingInvitationDids.has(participantDid)) existingOccurrenceInviteesSelectedForUpdate++;
        }

        return {
            success: true,
            candidates,
            counts: {
                effectiveParticipants: effective.statusByDid.size,
                added: candidates.length,
                alreadySelected: 0,
                existingOccurrenceInviteesSelectedForUpdate,
                notAttending: effective.notAttendingDids.size,
                ineligibleOrUnavailable,
            },
        };
    } catch (error) {
        console.error("Error loading series participant invitation candidates:", error);
        return {
            ...deniedResult,
        };
    }
}

export async function inviteUsersToEventOccurrenceAction(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
    userDids: string[],
    message?: string,
    options: { resendExisting?: boolean } = {},
): Promise<{
    success: boolean;
    message?: string;
    newlyInvited: number;
    updatedAndResent: number;
    alreadyInvitedNotResent: number;
    skipped: number;
}> {
    const emptyResult = { newlyInvited: 0, updatedAndResent: 0, alreadyInvitedNotResent: 0, skipped: 0 };
    try {
        const actorDid = await getAuthenticatedUserDid();
        if (!actorDid) return { success: false, message: "User not authenticated", ...emptyResult };
        const recipientValidation = validateRecipientInput(userDids);
        if (!recipientValidation.ok) return { success: false, message: recipientValidation.message, ...emptyResult };

        const actor = await getUserByDid(actorDid);
        if (!actor) return { success: false, message: "User not found", ...emptyResult };

        const target = await resolveManageableEventOccurrenceInvitationTarget(
            circleHandle,
            seriesId,
            occurrenceKey,
            actorDid,
        );
        if (!target.success) return { ...target, ...emptyResult };
        await assertEventHostCirclesWritable(target.event);
        if (target.event.stage !== "open") {
            return { success: false, message: "Invitations can only be sent for open events", ...emptyResult };
        }

        const normalizedMessage = message?.trim() || undefined;
        if (normalizedMessage && normalizedMessage.length > 500) {
            return { success: false, message: "Invitation message must be 500 characters or fewer", ...emptyResult };
        }

        const requestedDids = recipientValidation.recipients.filter((did) => didSchema.safeParse(did).success);
        const candidates = await getEligibleInviteCandidatesForCircle(
            target.circle,
            actorDid,
            undefined,
            Number.MAX_SAFE_INTEGER,
        );
        const eligibleDids = new Set(candidates.map((candidate) => candidate.did).filter(Boolean));
        const recipientDids = requestedDids.filter((did) => eligibleDids.has(did));
        const resolvedRecipients = (
            await Promise.all(
                recipientDids.map(async (recipientDid) => ({
                    recipientDid,
                    invitedUser: await getUserPrivate(recipientDid),
                })),
            )
        ).filter(
            (
                recipient,
            ): recipient is { recipientDid: string; invitedUser: NonNullable<typeof recipient.invitedUser> } =>
                Boolean(recipient.invitedUser),
        );

        let newlyInvited = 0;
        let updatedAndResent = 0;
        let alreadyInvitedNotResent = 0;
        const emails: Promise<void>[] = [];
        const circleId = target.circle._id!.toString();
        for (const { recipientDid, invitedUser } of resolvedRecipients) {
            const result = await upsertEventOccurrenceInvitation(
                {
                    seriesId,
                    occurrenceKey,
                    userDid: recipientDid,
                    message: normalizedMessage,
                    invitedBy: actorDid,
                    circleId,
                },
                { resendExisting: options.resendExisting === true },
            );
            if (result.status === "existing") {
                alreadyInvitedNotResent++;
                continue;
            }

            if (result.status === "inserted") {
                newlyInvited++;
                emails.push(emailNewEventInvitation(target.occurrenceId, circleId, invitedUser));
            } else updatedAndResent++;
            await notifyEventOccurrenceInvitation(
                circleId,
                target.occurrenceId,
                target.occurrenceStart,
                target.occurrenceEnd,
                actor,
                invitedUser,
                normalizedMessage,
            );
        }
        await Promise.all(emails);

        revalidatePath(`/circles/${circleHandle}/events/${target.occurrenceId}`);
        return {
            success: true,
            message: newlyInvited + updatedAndResent > 0 ? "Invitations and updates sent" : "No invitations were sent",
            newlyInvited,
            updatedAndResent,
            alreadyInvitedNotResent,
            skipped: userDids.length - resolvedRecipients.length,
        };
    } catch (error) {
        console.error("Error inviting users to event occurrence:", error);
        return { success: false, message: "Failed to send invitations", ...emptyResult };
    }
}

export async function getEventOccurrenceInviteesAction(
    circleHandle: string,
    seriesId: string,
    occurrenceKey: number,
): Promise<{ rows: EventOccurrenceInviteeRow[]; guests: EventGuestInviteeRow[] }> {
    const empty = { rows: [], guests: [] };
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid || !ObjectId.isValid(seriesId) || !isValidEventOccurrenceKey(occurrenceKey)) return empty;

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return empty;
        const occurrenceId = formatEventOccurrenceId(seriesId, new Date(occurrenceKey));
        const event = await getEventById(occurrenceId, userDid);
        if (!event || !isRouteCircleEventHost(circle._id!.toString(), event) || event.isOccurrenceCancelled) {
            return empty;
        }
        if (!(await canManageEvent(userDid, event))) {
            return empty;
        }

        const [seriesInvitations, occurrenceInvitations, rsvps, guests] = await Promise.all([
            EventInvitations.find({ eventId: seriesId }).toArray(),
            EventOccurrenceInvitations.find({ seriesId, occurrenceKey }).toArray(),
            EventOccurrenceRsvps.find({ seriesId, occurrenceKey }).toArray(),
            listGuestInvitees(new ObjectId(seriesId).toHexString(), occurrenceKey),
        ]);
        const records = mergeEventOccurrenceInvitees(seriesInvitations, occurrenceInvitations, rsvps);
        const users = await getCirclesByDids(records.map((record) => record.userDid));
        const usersByDid = new Map(users.map((user) => [user.did, user]));

        return {
            guests,
            rows: records.flatMap((record) => {
                const user = usersByDid.get(record.userDid);
                return user ? [{ ...record, user }] : [];
            }),
        };
    } catch (error) {
        console.error("Error loading event occurrence invitees:", error);
        return empty;
    }
}

/**
 * Invite users to an event
 */
export async function inviteUsersToEventAction(
    circleHandle: string,
    eventId: string,
    userDids: string[],
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };
        const recipientValidation = validateRecipientInput(userDids);
        if (!recipientValidation.ok) return { success: false, message: recipientValidation.message };

        const user = await getUserByDid(userDid);
        if (!user) return { success: false, message: "User not found" };

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const event = await getEventById(eventId, userDid);
        if (!event) return { success: false, message: "Event not found" };
        if (event.stage !== "open" || event.isRecurringInstance) {
            return { success: false, message: "Invitations can only be sent for open events" };
        }
        await assertEventHostCirclesWritable(event);
        if (!isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "This event is not hosted by this circle" };
        }
        if (!(await canManageEvent(userDid, event))) {
            return { success: false, message: "Not authorized to invite users to this event" };
        }

        await inviteUsersToEvent(String(event._id), circle._id!.toString(), recipientValidation.recipients, user);

        revalidatePath(`/circles/${circleHandle}/events/${eventId}`);
        return { success: true, message: "Invitations sent" };
    } catch (error) {
        console.error("Error inviting users to event:", error);
        return { success: false, message: "Failed to send invitations" };
    }
}

export async function inviteEventGuestsAction(
    circleHandle: string,
    eventId: string,
    recipients: string[],
    previewKey: string,
) {
    const unavailable = { success: false as const, message: "This event is unavailable for guest invitations." };
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return unavailable;
        const occurrence = parseEventOccurrenceId(eventId);
        const targetId = occurrence?.seriesId ?? eventId;
        if (!ObjectId.isValid(targetId)) return unavailable;
        const circle = await getCircleByHandle(circleHandle);
        if (!circle?._id || !(await isAuthorized(userDid, String(circle._id), features.events.view))) return unavailable;
        const event = await getEventById(eventId, userDid);
        const circleId = String(circle._id);
        if (!event || !isRouteCircleEventHost(circleId, event) || !(await canManageEvent(userDid, event))) {
            return unavailable;
        }
        await assertEventHostCirclesWritable(event);
        const result = await sendGuestInvitations(
            { eventId: new ObjectId(targetId).toHexString(), occurrenceKey: occurrence?.occurrenceKey ?? null, circleId },
            userDid,
            recipients,
            previewKey,
        );
        if (result.success) revalidatePath(`/circles/${circleHandle}/events/${eventId}`);
        return result;
    } catch {
        // Invitation data and request details may contain private guest information.
        console.error("Could not complete guest invitations");
        return {
            success: false as const,
            message: "Could not complete the guest invitations. Check the invitation list before trying again.",
        };
    }
}

async function resolveExternalInviteTarget(
    circleHandle: string,
    eventId: string,
    input: string,
): Promise<
    | {
          success: true;
          userDid: string;
          inviter: Circle;
          target: Circle;
          event: EventDisplay;
          circle: Circle;
      }
    | { success: false; message: string }
> {
    const userDid = await getAuthenticatedUserDid();
    if (!userDid) {
        return { success: false, message: "User not authenticated" };
    }

    const inviter = await getUserByDid(userDid);
    if (!inviter) {
        return { success: false, message: "User not found" };
    }

    const circle = await getCircleByHandle(circleHandle);
    if (!circle) {
        return { success: false, message: "Circle not found" };
    }

    const event = await getEventById(eventId, userDid);
    if (!event || !isRouteCircleEventHost(circle._id!.toString(), event)) {
        return { success: false, message: "Event not found" };
    }
    if (event.stage !== "open" || event.isRecurringInstance) {
        return { success: false, message: "Invitations can only be sent for open events" };
    }

    if (!(await canManageEvent(userDid, event))) {
        return { success: false, message: EXTERNAL_EVENT_INVITE_ERRORS.unauthorized };
    }

    const handle = resolveExternalEventInviteHandle(input);
    if (!handle) {
        return { success: false, message: EXTERNAL_EVENT_INVITE_ERRORS.notFound };
    }

    const target = await getUserByHandle(handle);
    if (!target) {
        return { success: false, message: EXTERNAL_EVENT_INVITE_ERRORS.notFound };
    }

    const targetDid = target.did;
    if (!targetDid) {
        return { success: false, message: EXTERNAL_EVENT_INVITE_ERRORS.cannotInvite };
    }

    const canonicalEventId = String(event._id);
    const [existingInvitation, existingRsvp] = await Promise.all([
        EventInvitations.findOne({ eventId: canonicalEventId, userDid: targetDid }, { projection: { _id: 1 } }),
        EventRsvps.findOne(
            { eventId: canonicalEventId, userDid: targetDid, status: { $ne: "cancelled" } },
            { projection: { _id: 1 } },
        ),
    ]);

    const profileError = getExternalEventInviteProfileError({
        target,
        inviterDid: userDid,
        alreadyInvited: Boolean(existingInvitation),
        alreadyAttending: Boolean(existingRsvp),
    });
    if (profileError) {
        return { success: false, message: profileError };
    }

    return { success: true, userDid, inviter, target, event, circle };
}

export async function resolveExternalEventInviteAction(
    circleHandle: string,
    eventId: string,
    input: string,
): Promise<ResolveExternalEventInviteActionResult> {
    try {
        const resolved = await resolveExternalInviteTarget(circleHandle, eventId, input);
        if (!resolved.success) {
            return resolved;
        }

        return {
            success: true,
            user: {
                did: resolved.target.did!,
                name: resolved.target.name || resolved.target.handle || "Member",
                handle: resolved.target.handle,
                ...(resolved.target.picture?.url ? { picture: { url: resolved.target.picture.url } } : {}),
            },
        };
    } catch (error) {
        console.error("Error resolving external event invite:", error);
        return { success: false, message: EXTERNAL_EVENT_INVITE_ERRORS.notFound };
    }
}

export async function inviteExternalUserToEventAction(
    circleHandle: string,
    eventId: string,
    input: string,
    expectedDid: string,
): Promise<{ success: boolean; message?: string }> {
    try {
        const resolved = await resolveExternalInviteTarget(circleHandle, eventId, input);
        if (!resolved.success) {
            return resolved;
        }
        if (resolved.target.did !== expectedDid) {
            return { success: false, message: "This profile changed. Find the member again before sending." };
        }
        await assertEventHostCirclesWritable(resolved.event);

        const circleId = resolved.circle._id!.toString();
        const canonicalEventId = String(resolved.event._id);
        if (!(await insertEventInvitation(canonicalEventId, circleId, resolved.target.did!))) {
            return { success: false, message: EXTERNAL_EVENT_INVITE_ERRORS.duplicate };
        }

        const invitedUser = await getUserPrivate(resolved.target.did!);
        await Promise.all([
            notifyEventInvitation(canonicalEventId, circleId, resolved.inviter, invitedUser),
            emailNewEventInvitation(canonicalEventId, circleId, invitedUser),
        ]);

        revalidatePath(`/circles/${circleHandle}/events/${eventId}`);
        return { success: true, message: "Invitation sent" };
    } catch (error) {
        console.error("Error inviting external user to event:", error);
        return { success: false, message: "Failed to send invitation" };
    }
}

type GetAttendeesActionResult = {
    users: Circle[];
};

export async function getAttendeesAction(circleHandle: string, eventId: string): Promise<GetAttendeesActionResult> {
    const defaultResult: GetAttendeesActionResult = { users: [] };

    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return defaultResult;

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return defaultResult;

        const canView = await isAuthorized(userDid, circle._id as string, features.events.view);
        if (!canView) return defaultResult;

        const users = await listAttendees(eventId, "going");
        return { users };
    } catch (error) {
        console.error("Error in getAttendeesAction:", error);
        return defaultResult;
    }
}

type GetAttendeesWithDetailsActionResult = {
    attendees: { user: Circle; message?: string }[];
};

export async function getAttendeesWithDetailsAction(
    circleHandle: string,
    eventId: string,
): Promise<GetAttendeesWithDetailsActionResult> {
    const defaultResult: GetAttendeesWithDetailsActionResult = { attendees: [] };

    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return defaultResult;

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return defaultResult;

        const canView = await isAuthorized(userDid, circle._id as string, features.events.view);
        if (!canView) return defaultResult;

        const attendees = await listAttendeesWithDetails(eventId, "going");
        return { attendees };
    } catch (error) {
        console.error("Error in getAttendeesWithDetailsAction:", error);
        return defaultResult;
    }
}

/**
 * Get invited users for an event
 */
export async function getInvitedUsersAction(
    circleHandle: string,
    eventId: string,
    includeResponses = false,
): Promise<GetInvitedUsersActionResult> {
    const defaultResult: GetInvitedUsersActionResult = { success: false, users: [], guests: [] };

    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return defaultResult;

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return defaultResult;

        const canView = await isAuthorized(userDid, circle._id as string, features.events.view);
        if (!canView) return defaultResult;

        const event = await getEventById(eventId, userDid);
        if (!event || event.isRecurringInstance || !isRouteCircleEventHost(circle._id!.toString(), event)) {
            return defaultResult;
        }

        const canonicalEventId = String(event._id);
        const invitations = await EventInvitations.find(
            { eventId: canonicalEventId },
            { projection: { _id: 0, userDid: 1, status: 1 } },
        ).toArray();
        const invitationByDid = new Map(invitations.map((invitation) => [invitation.userDid, invitation.status]));
        const invitedDids = [...invitationByDid.keys()].filter(Boolean);
        // Only managers may see responses, including RSVPs the invitee chose to keep off the public attendee list.
        const canViewResponses = includeResponses && (await canManageEvent(userDid, event));
        const [users, rsvps, guests] = await Promise.all([
            invitedDids.length ? getCirclesByDids(invitedDids) : [],
            canViewResponses && invitedDids.length
                ? EventRsvps.find(
                      { eventId: canonicalEventId, userDid: { $in: invitedDids } },
                      { projection: { _id: 0, userDid: 1, status: 1 } },
                  ).toArray()
                : [],
            canViewResponses ? listGuestInvitees(canonicalEventId, null) : [],
        ]);
        const rsvpByDid = new Map(rsvps.map((rsvp) => [rsvp.userDid, rsvp.status]));
        return {
            success: true,
            guests,
            users: users.flatMap((user) => {
                if (!user.did) return [];
                const invitationStatus = invitationByDid.get(user.did);
                const rsvpStatus = rsvpByDid.get(user.did);
                const invitationResponse =
                    invitationStatus === "declined" ? "cancelled" : invitationStatus === "accepted" ? "going" : "pending";
                const response = rsvpStatus === "waitlist" ? "interested" : rsvpStatus ?? invitationResponse;
                return [
                    {
                        did: user.did,
                        name: user.name || user.handle || "Member",
                        handle: user.handle,
                        ...(user.picture?.url ? { picture: { url: user.picture.url } } : {}),
                        ...(canViewResponses ? { response } : {}),
                    },
                ];
            }),
        };
    } catch (error) {
        console.error("Error in getInvitedUsersAction:", error);
        return defaultResult;
    }
}

/**
 * RSVP with options (isPublic + message)
 */
export async function rsvpEventWithOptionsAction(
    circleHandle: string,
    eventId: string,
    status: "going" | "interested" | "waitlist",
    options?: { isPublic?: boolean; message?: string },
): Promise<{ success: boolean; message?: string }> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "User not authenticated" };

        const user = await getUserPrivate(userDid);
        if (!user) return { success: false, message: "User not found" };
        if (!canParticipate(user)) {
            return { success: false, message: getParticipationRequiredMessage("RSVP to events") };
        }

        const circle = await getCircleByHandle(circleHandle);
        if (!circle) return { success: false, message: "Circle not found" };

        const canRsvp = await isAuthorized(userDid, circle._id as string, features.events.rsvp);
        if (!canRsvp) return { success: false, message: "Not authorized to RSVP" };

        const event = await getEventById(eventId, userDid);
        if (!event || !isRouteCircleEventHost(circle._id!.toString(), event)) {
            return { success: false, message: "Event not found" };
        }

        const ok = await upsertRsvp(
            eventId,
            circle._id!.toString(),
            userDid,
            status,
            undefined,
            options?.isPublic,
            options?.message,
        );
        if (!ok) return { success: false, message: "Failed to RSVP" };

        revalidatePath(`/circles/${circleHandle}/events`);
        revalidatePath(`/circles/${circleHandle}/events/${eventId}`);
        return { success: true, message: "RSVP updated" };
    } catch (error) {
        console.error("Error RSVPing with options:", error);
        return { success: false, message: "Failed to RSVP" };
    }
}

/**
 * Add a comment to an event (via its shadow post)
 */
export async function addEventCommentAction(
    eventId: string,
    data: { content: string; parentCommentId?: string | null },
) {
    const userDid = await getAuthenticatedUserDid();
    if (!userDid) throw new Error("Unauthorized");

    const user = await getUserByDid(userDid);
    if (!user) throw new Error("User not found");

    return addEventCommentWithDependencies(eventId, data, userDid, {
        findEvent: getEventById,
        resolvePost: resolveReadablePostContext,
        assertHostsWritable: assertEventHostCirclesWritable,
        authorizeComment: (did, circleId) => isAuthorized(did, circleId, features.feed.comment),
        createComment: createCommentForAuthorizedPost,
        createDependencies: {
            insertComment: (comment) => Comments.insertOne(comment),
            incrementParentReplies: async (id) => {
                await Comments.updateOne({ _id: id }, { $inc: { replies: 1 } });
            },
            now: () => new Date(),
        },
        prepareComment: prepareAuthoredComment,
        findParentComment: async (id) => Comments.findOne({ _id: id }, { projection: { postId: 1 } }),
        toCommentDto,
        sanitizeComments: sanitizeCommentMentions,
    });
}

/**
 * Get event with comments (via its shadow post)
 */
export async function getEventWithCommentsAction(eventId: string) {
    const viewerDid = await resolveFeedActionViewerDid();
    const event = await getEventById(eventId, viewerDid || "");
    if (!event) throw new Error("Event not found");
    const comments = await getReadableEventCommentDtos(event, viewerDid);
    if (!comments) throw new Error("Event not found");
    return { ...event, comments };
}

/**
 * Get circles by search query
 */
export async function getCirclesBySearchQueryAction(
    query: string,
    limit: number = 10,
    circleType?: CircleType,
): Promise<GetCirclesBySearchQueryActionResult> {
    const defaultResult: GetCirclesBySearchQueryActionResult = { circles: [] };

    try {
        const userDid = await getAuthenticatedUserDid();
        const circles = await getDiscoverableCirclesBySearchQuery(query, limit, circleType, userDid);
        return { circles };
    } catch (error) {
        console.error("Error in getCirclesBySearchQueryAction:", error);
        return defaultResult;
    }
}

export async function getEventInviteCandidatesAction(
    circleHandle: string,
    eventId: string,
    query: string = "",
    limit: number = 100,
): Promise<GetInviteCandidatesActionResult> {
    const defaultResult: GetInviteCandidatesActionResult = {
        candidates: [],
        canBulkInviteCircleMembers: false,
        circleMemberCount: 0,
    };

    try {
        const target = await resolveEventInviteCandidateTarget(circleHandle, eventId);
        if (!target) return defaultResult;
        const { userDid } = target;

        const [candidates, circleMemberCandidates] = await Promise.all([
            getEligibleInviteCandidatesForCircle(target.circle, userDid, query, limit),
            getEligibleCircleMemberInviteCandidates(target.circle, userDid),
        ]);

        return {
            candidates,
            canBulkInviteCircleMembers: true,
            circleMemberCount: circleMemberCandidates.length,
        };
    } catch (error) {
        console.error("Error in getEventInviteCandidatesAction:", error);
        return defaultResult;
    }
}

export async function getEventCircleMemberInviteCandidatesAction(
    circleHandle: string,
    eventId: string,
): Promise<GetCircleMemberInviteCandidatesActionResult> {
    const defaultResult: GetCircleMemberInviteCandidatesActionResult = {
        candidates: [],
        count: 0,
        success: false,
    };

    try {
        const target = await resolveEventInviteCandidateTarget(circleHandle, eventId);
        if (!target) return defaultResult;
        const { userDid } = target;

        const candidates = await getEligibleCircleMemberInviteCandidates(target.circle, userDid);
        return {
            candidates,
            count: candidates.length,
            success: true,
        };
    } catch (error) {
        console.error("Error in getEventCircleMemberInviteCandidatesAction:", error);
        return defaultResult;
    }
}

/**
 * Hide a cancelled event from the current user's timelines and calendars.
 */
export async function hideCancelledEventAction(
    circleHandle: string,
    eventId: string,
): Promise<HideCancelledEventResult> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) {
            return { success: false, message: "Not authenticated" };
        }

        if (!ObjectId.isValid(eventId)) {
            return { success: false, message: "Invalid event ID" };
        }

        const [event, user] = await Promise.all([getEventById(eventId, userDid), getPrivateUserByDid(userDid)]);

        if (!event) {
            return { success: false, message: "Event not found" };
        }
        const routeCircle = await getCircleByHandle(circleHandle);
        if (!routeCircle || !routeCircle._id || !isRouteCircleEventHost(routeCircle._id.toString(), event)) {
            return { success: false, message: "Event does not belong to this circle" };
        }

        if (!user || !user._id) {
            return { success: false, message: "User not found" };
        }

        const canView = await isAuthorized(userDid, routeCircle._id.toString(), features.events.view);
        if (!canView) {
            return { success: false, message: "Not authorized" };
        }

        if (event.stage !== "cancelled") {
            return { success: false, message: "Only cancelled events can be hidden" };
        }

        const hidden = user.hiddenCancelledEventIds || [];
        if (hidden.includes(eventId)) {
            return { success: true, message: "Event already hidden" };
        }

        const updatedHidden = [...hidden, eventId];
        await updateUser({ _id: user._id, hiddenCancelledEventIds: updatedHidden }, userDid);

        return { success: true };
    } catch (error) {
        console.error("Error in hideCancelledEventAction:", error);
        return { success: false, message: "Failed to hide event" };
    }
}

/**
 * Remove a cancelled event from the user's hidden list.
 */
export async function unhideCancelledEventAction(
    circleHandle: string,
    eventId: string,
): Promise<HideCancelledEventResult> {
    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) {
            return { success: false, message: "Not authenticated" };
        }

        if (!ObjectId.isValid(eventId)) {
            return { success: false, message: "Invalid event ID" };
        }

        const [event, user] = await Promise.all([getEventById(eventId, userDid), getPrivateUserByDid(userDid)]);

        if (!event) {
            return { success: false, message: "Event not found" };
        }
        const routeCircle = await getCircleByHandle(circleHandle);
        if (!routeCircle || !routeCircle._id || !isRouteCircleEventHost(routeCircle._id.toString(), event)) {
            return { success: false, message: "Event does not belong to this circle" };
        }

        if (!user || !user._id) {
            return { success: false, message: "User not found" };
        }

        const canView = await isAuthorized(userDid, routeCircle._id.toString(), features.events.view);
        if (!canView) {
            return { success: false, message: "Not authorized" };
        }

        const hidden = user.hiddenCancelledEventIds || [];
        if (!hidden.includes(eventId)) {
            return { success: true, message: "Event is not hidden" };
        }

        const updatedHidden = hidden.filter((id) => id !== eventId);
        await updateUser({ _id: user._id, hiddenCancelledEventIds: updatedHidden }, userDid);

        return { success: true };
    } catch (error) {
        console.error("Error in unhideCancelledEventAction:", error);
        return { success: false, message: "Failed to unhide event" };
    }
}
