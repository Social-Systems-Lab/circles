import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { isDuplicateKeyError } from "./feed-indexes";
import {
    isEventNoticeboardBound,
    normalizeCanonicalObjectId,
    type EventNoticeboardFeedBinding,
    type EventNoticeboardPostBinding,
} from "./noticeboard-source-binding-policy";

export const EVENT_NOTICEBOARD_UNAVAILABLE_MESSAGE = "Noticeboard unavailable.";

export type ValidatedEventNoticeboardEntry = {
    hostCircleId: string;
    postId: string;
    classification: "current" | "stale";
};

export type ValidatedEventNoticeboardContext = {
    eventId: string;
    primaryCircleId: string;
    existingHostCircleIds: string[];
    requestedHostCircleIds?: string[];
    entriesByCircleId: Record<string, ValidatedEventNoticeboardEntry>;
};

const isPlainRecordObject = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const isPlainEmptyObject = (value: unknown): boolean =>
    isPlainRecordObject(value) && Object.keys(value).length === 0;

export const hasStoredEventNoticeboardReferences = ({
    noticeboardPostId,
    noticeboardPostIdsByCircleId,
}: {
    noticeboardPostId?: unknown;
    noticeboardPostIdsByCircleId?: unknown;
}): boolean => {
    if (noticeboardPostId !== null && noticeboardPostId !== undefined) return true;
    if (noticeboardPostIdsByCircleId === null || noticeboardPostIdsByCircleId === undefined) return false;
    return !isPlainEmptyObject(noticeboardPostIdsByCircleId);
};

export const shouldOrchestrateEventNoticeboardUpdate = ({
    publicationRequested,
    hasStoredNoticeboardState,
    hasUnlinkedAnnouncement = false,
}: {
    publicationRequested: boolean;
    hasStoredNoticeboardState: boolean;
    hasUnlinkedAnnouncement?: boolean;
}): boolean => publicationRequested || hasStoredNoticeboardState || hasUnlinkedAnnouncement;

// A post insert can succeed before its Event backlink is written. Retries and
// concurrent requests converge on the same Mongo _id, scoped to the Event and host.
export const buildEventNoticeboardPostId = (eventId: string, circleId: string): string | null => {
    const canonicalEventId = normalizeCanonicalObjectId(eventId);
    const canonicalCircleId = normalizeCanonicalObjectId(circleId);
    if (!canonicalEventId || !canonicalCircleId) return null;

    const key = createHash("sha256")
        .update(`circles:event-noticeboard:${canonicalEventId}:${canonicalCircleId}`)
        .digest("hex");
    return new ObjectId(key.slice(0, 24)).toHexString();
};

// Existence-only probe for the unshare decision. Cleanup revalidates the binding
// before any Post is deleted.
export async function hasEventNoticeboardAnnouncement({
    eventId: rawEventId,
    primaryCircleId: rawPrimaryCircleId,
    hostCircleIds: rawHostCircleIds,
    findPostById,
}: {
    eventId: unknown;
    primaryCircleId: unknown;
    hostCircleIds: unknown;
    findPostById: (id: ObjectId) => Promise<EventNoticeboardPostBinding | null>;
}): Promise<boolean> {
    const eventId = normalizeCanonicalObjectId(rawEventId);
    const primaryCircleId = normalizeCanonicalObjectId(rawPrimaryCircleId);
    const hostCircleIds = primaryCircleId
        ? normalizeExistingHostIds(rawHostCircleIds, primaryCircleId)
        : null;
    if (!eventId || !primaryCircleId || !hostCircleIds) return false;

    for (const hostCircleId of hostCircleIds) {
        const postId = buildEventNoticeboardPostId(eventId, hostCircleId);
        if (!postId) return false;
        if (await findPostById(new ObjectId(postId))) return true;
    }
    return false;
}

export async function createOrReuseEventNoticeboardPost({
    eventId: rawEventId,
    circleId: rawCircleId,
    feed,
    findPost,
    createPost,
    updatePost,
}: {
    eventId: string;
    circleId: string;
    feed: EventNoticeboardFeedBinding;
    findPost: (id: ObjectId) => Promise<EventNoticeboardPostBinding | null>;
    createPost: (id: ObjectId) => Promise<unknown>;
    updatePost: (id: string) => Promise<void>;
}): Promise<string> {
    const eventId = normalizeCanonicalObjectId(rawEventId);
    const circleId = normalizeCanonicalObjectId(rawCircleId);
    if (!eventId || !circleId) throw new Error(EVENT_NOTICEBOARD_UNAVAILABLE_MESSAGE);

    const postId = buildEventNoticeboardPostId(eventId, circleId);
    if (!postId) throw new Error(EVENT_NOTICEBOARD_UNAVAILABLE_MESSAGE);
    const id = new ObjectId(postId);
    let post = await findPost(id);
    if (!post) {
        try {
            await createPost(id);
            return postId;
        } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
            post = await findPost(id);
        }
    }

    if (
        post?.parentItemType !== "event" ||
        normalizeCanonicalObjectId(post.parentItemId) !== eventId ||
        !isEventNoticeboardBound({
            storedNoticeboardPostId: postId,
            post,
            feed,
            expectedEventId: eventId,
            expectedCircleId: circleId,
        })
    ) {
        throw new Error(EVENT_NOTICEBOARD_UNAVAILABLE_MESSAGE);
    }
    await updatePost(postId);
    return postId;
}

const normalizeIdList = (values: unknown): string[] | null => {
    if (!Array.isArray(values)) return null;
    const result: string[] = [];
    const seen = new Set<string>();
    for (const value of values) {
        const id = normalizeCanonicalObjectId(value);
        if (!id) return null;
        if (!seen.has(id)) result.push(id);
        seen.add(id);
    }
    return result;
};

const normalizeExistingHostIds = (values: unknown, primaryCircleId: string): string[] | null => {
    if (values === null || values === undefined) return [primaryCircleId];
    const normalized = normalizeIdList(values);
    return normalized ? [primaryCircleId, ...normalized.filter((id) => id !== primaryCircleId)] : null;
};

export const resolveEventNoticeboardBindings = async ({
    eventId: rawEventId,
    primaryCircleId: rawPrimaryCircleId,
    existingHostCircleIds: rawExistingHostCircleIds,
    requestedHostCircleIds: rawRequestedHostCircleIds,
    noticeboardPostId: rawPrimaryPostId,
    noticeboardPostIdsByCircleId: rawMap,
    findPostById,
    findFeedById,
}: {
    eventId: unknown;
    primaryCircleId: unknown;
    existingHostCircleIds: unknown;
    requestedHostCircleIds?: unknown;
    noticeboardPostId?: unknown;
    noticeboardPostIdsByCircleId?: unknown;
    findPostById: (id: ObjectId) => Promise<EventNoticeboardPostBinding | null>;
    findFeedById: (id: ObjectId) => Promise<EventNoticeboardFeedBinding | null>;
}): Promise<ValidatedEventNoticeboardContext | null> => {
    const eventId = normalizeCanonicalObjectId(rawEventId);
    const primaryCircleId = normalizeCanonicalObjectId(rawPrimaryCircleId);
    const existingHostCircleIds = primaryCircleId
        ? normalizeExistingHostIds(rawExistingHostCircleIds, primaryCircleId)
        : null;
    const requestedHostCircleIds =
        rawRequestedHostCircleIds === undefined ? undefined : normalizeIdList(rawRequestedHostCircleIds);
    if (!eventId || !primaryCircleId || !existingHostCircleIds || requestedHostCircleIds === null) return null;

    const hasPrimary = rawPrimaryPostId !== null && rawPrimaryPostId !== undefined;
    const hasMapValue = rawMap !== null && rawMap !== undefined;
    if (hasMapValue && !isPlainRecordObject(rawMap)) return null;
    const hasStoredMapEntries = hasMapValue && Object.keys(rawMap).length > 0;

    const canonicalMap: Record<string, string> = {};
    const postOwners = new Map<string, string>();
    for (const [rawKey, rawValue] of Object.entries(rawMap || {})) {
        const key = normalizeCanonicalObjectId(rawKey);
        const value = normalizeCanonicalObjectId(rawValue);
        if (!key || !value || Object.prototype.hasOwnProperty.call(canonicalMap, key)) return null;
        const priorOwner = postOwners.get(value);
        if (priorOwner && priorOwner !== key) return null;
        canonicalMap[key] = value;
        postOwners.set(value, key);
    }

    const primaryPostId = hasPrimary ? normalizeCanonicalObjectId(rawPrimaryPostId) : null;
    if (hasPrimary && !primaryPostId) return null;
    if (hasStoredMapEntries && !hasPrimary) return null;
    const mapPrimaryPostId = canonicalMap[primaryCircleId];
    if (hasPrimary && mapPrimaryPostId && mapPrimaryPostId !== primaryPostId) return null;
    if (hasPrimary && !hasStoredMapEntries) {
        const priorOwner = postOwners.get(primaryPostId!);
        if (priorOwner && priorOwner !== primaryCircleId) return null;
        canonicalMap[primaryCircleId] = primaryPostId!;
        postOwners.set(primaryPostId!, primaryCircleId);
    }

    // Cleanup can delete the announcement Posts and then fail to clear/update the
    // backlink map. A missing referenced Post is forgotten only when its ID is the
    // deterministic announcement ID for this Event and host. Random/legacy IDs stay
    // fail-closed, and no additional Posts are discovered or deleted from this path.
    let primaryStaleBacklink = false;
    for (const [hostCircleId, postId] of Object.entries(canonicalMap)) {
        const post = await findPostById(new ObjectId(postId));
        if (post) continue;
        const deterministicPostId = buildEventNoticeboardPostId(eventId, hostCircleId);
        if (deterministicPostId !== postId) return null;
        delete canonicalMap[hostCircleId];
        postOwners.delete(postId);
        if (hostCircleId === primaryCircleId) primaryStaleBacklink = true;
    }
    if (hasStoredMapEntries && !canonicalMap[primaryCircleId] && !primaryStaleBacklink) return null;

    // A Post insert can succeed before its Event backlink is written. Discover only
    // deterministic announcements for the Event's existing authorized hosts; never
    // query by parentItemId or broaden cleanup to former hosts or legacy random IDs.
    for (const hostCircleId of existingHostCircleIds) {
        if (canonicalMap[hostCircleId]) continue;
        const candidatePostId = buildEventNoticeboardPostId(eventId, hostCircleId);
        if (!candidatePostId) continue;
        const candidate = await findPostById(new ObjectId(candidatePostId));
        if (!candidate) continue;
        if (
            candidate.parentItemType !== "event" ||
            normalizeCanonicalObjectId(candidate.parentItemId) !== eventId
        )
            continue;
        const candidateFeedId = normalizeCanonicalObjectId(candidate.feedId);
        if (!candidateFeedId) continue;
        const candidateFeed = await findFeedById(new ObjectId(candidateFeedId));
        if (
            !isEventNoticeboardBound({
                storedNoticeboardPostId: candidatePostId,
                post: candidate,
                feed: candidateFeed,
                expectedEventId: eventId,
                expectedCircleId: hostCircleId,
            })
        )
            continue;
        canonicalMap[hostCircleId] = candidatePostId;
    }

    const currentIds = new Set(existingHostCircleIds);
    const entriesByCircleId: Record<string, ValidatedEventNoticeboardEntry> = {};
    for (const [hostCircleId, postId] of Object.entries(canonicalMap)) {
        const post = await findPostById(new ObjectId(postId));
        const feedId = normalizeCanonicalObjectId(post?.feedId);
        if (!post || !feedId) return null;
        const feed = await findFeedById(new ObjectId(feedId));
        if (
            !isEventNoticeboardBound({
                storedNoticeboardPostId: postId,
                post,
                feed,
                expectedEventId: eventId,
                expectedCircleId: hostCircleId,
            })
        )
            return null;
        entriesByCircleId[hostCircleId] = {
            hostCircleId,
            postId,
            classification: currentIds.has(hostCircleId) ? "current" : "stale",
        };
    }

    return { eventId, primaryCircleId, existingHostCircleIds, requestedHostCircleIds, entriesByCircleId };
};
