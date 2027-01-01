import { ObjectId } from "mongodb";
import {
    circleModerationStatusSchema,
    circleTypeSchema,
    circleVisibilitySchema,
    type Circle,
    type Member,
    type PrivateMedia,
} from "@/models/models";
import {
    REPOSITORY_MEDIA_RESOURCE,
    repositoryDocumentSchema,
    repositoryIdSchema,
    type RepositoryCategory,
    type RepositoryDocument,
} from "@/models/repository";
import { canReadCircleByLifecycle, canWriteCircleByLifecycle } from "./circle-lifecycle-policy";
import { isCirclePublished } from "./circle-publication-policy";
import { evaluateCircleVisibilityAccess } from "./circle-visibility-policy";
import { repositoryGroupsForMatrix, repositoryRuleGroups } from "./repository-rules";

type RepositoryOperation =
    | {
          action:
              | "list"
              | "upload"
              | "create-category"
              | "manage-catalog"
              | "manage-recycle-bin"
              | "storage-usage"
              | "list-recycled"
              | "reconcile-uploads";
      }
    | { action: "edit-category" | "delete-category"; category: RepositoryCategory }
    | { action: "read" | "edit" | "recycle" | "restore"; document: RepositoryDocument };

type RepositoryAccessDependencies = {
    findCircle: (circleId: string) => Promise<Circle | null>;
    findMember: (viewerDid: string, circleId: string) => Promise<Member | null>;
    canEditAbout?: (viewerDid: string, circleId: string) => Promise<boolean>;
    isBackendEnabled?: () => boolean;
};

export const isRepositoryBackendEnabled = () => process.env.REPOSITORY_BACKEND_ENABLED === "true";

const canonicalAccessDependencies: RepositoryAccessDependencies = {
    isBackendEnabled: isRepositoryBackendEnabled,
    findCircle: async (circleId) => {
        const { Circles } = await import("./db");
        return Circles.findOne({ _id: new ObjectId(circleId) });
    },
    findMember: async (userDid, circleId) => {
        const { Members } = await import("./db");
        return Members.findOne({ userDid, circleId });
    },
    canEditAbout: async (viewerDid, circleId) => {
        const { isAuthorized } = await import("@/lib/auth/auth");
        const { features } = await import("./constants");
        return isAuthorized(viewerDid, circleId, features.settings.edit_about);
    },
};

export async function getRepositoryAccess(
    viewerDid: string | undefined,
    circleId: string,
    dependencies = canonicalAccessDependencies,
) {
    if (!viewerDid || dependencies.isBackendEnabled?.() === false || !repositoryIdSchema.safeParse(circleId).success) {
        return null;
    }

    const circle = await dependencies.findCircle(circleId);
    if (
        !circle ||
        circle._id?.toString() !== circleId ||
        !Array.isArray(circle.enabledModules) ||
        !circle.enabledModules.includes("repository")
    ) {
        return null;
    }
    if (circle.circleType !== undefined && !circleTypeSchema.safeParse(circle.circleType).success) return null;
    if (circle.visibility !== undefined && !circleVisibilitySchema.safeParse(circle.visibility).success) return null;
    if (circle.circleType === "user" && circle.visibility === "secret") return null;

    // Repository lifecycle applies to all circles, including personal profiles.
    const lifecycle = { moderationStatus: circle.moderationStatus };
    if (
        lifecycle.moderationStatus !== undefined &&
        !circleModerationStatusSchema.safeParse(lifecycle.moderationStatus).success
    ) {
        return null;
    }
    if (!canReadCircleByLifecycle(lifecycle)) return null;

    const member = await dependencies.findMember(viewerDid, circleId);
    const isMember = member?.userDid === viewerDid && member.circleId === circleId;
    const profileOwner = circle.circleType === "user" && circle.did === viewerDid;
    if ((!isMember && !profileOwner) || !evaluateCircleVisibilityAccess({ circle, viewerDid, isMember }).canRead) {
        return null;
    }
    if (
        !isCirclePublished(circle) &&
        !profileOwner &&
        circle.createdBy !== viewerDid &&
        !(await dependencies.canEditAbout?.(viewerDid, circleId))
    ) {
        return null;
    }

    const assigned = isMember ? member.userGroups : undefined;
    const retired = new Set(circle.retiredUserGroupHandles);
    const groupHandles = repositoryGroupsForMatrix(circle.userGroups ?? [])
        .map(({ handle }) => handle)
        .filter((handle) => /^[a-zA-Z0-9-]{1,20}$/.test(handle) && !retired.has(handle));
    const groups = Array.isArray(assigned) ? assigned.filter((group) => groupHandles.includes(group)) : [];
    const canReview = profileOwner || groups.includes("admins");
    const rules = circle.accessRules?.repository;
    // A missing or empty assignment was a valid legacy membership. Unknown assignments are not groupless.
    const groupless = isMember && (assigned === undefined || (Array.isArray(assigned) && assigned.length === 0));
    const viewGroups = groupless ? ["members"] : groups;
    const hasRule = (rule: "view" | "upload" | "manage_catalog") =>
        canReview || repositoryRuleGroups(rule, rules, groupHandles).some((group) => (rule === "view" ? viewGroups : groups).includes(group));
    if (rules?.view !== undefined && !hasRule("view")) return null;

    const writable = canWriteCircleByLifecycle(lifecycle);
    return {
        canReview,
        canUpload: writable && hasRule("upload"),
        canManage: writable && hasRule("manage_catalog"),
        canRecycle: writable && canReview,
    };
}

// Callers supply the authenticated DID and persisted targets. The page and byte routes use the same policy.
export async function canAccessRepository(
    viewerDid: string | undefined,
    circleId: string,
    operation: RepositoryOperation,
    dependencies = canonicalAccessDependencies,
): Promise<boolean> {
    if ("document" in operation && operation.document?.circleId !== circleId) return false;
    if ("category" in operation && operation.category?.circleId !== circleId) return false;
    const access = await getRepositoryAccess(viewerDid, circleId, dependencies);
    if (!access) return false;

    const documentState = "document" in operation ? operation.document.lifecycle?.state : undefined;
    switch (operation.action) {
        case "list":
            return true;
        case "storage-usage":
        case "list-recycled":
            return access.canReview;
        case "manage-recycle-bin":
        case "reconcile-uploads":
            return access.canRecycle;
        case "read":
            return documentState === "active";
        case "edit":
            return access.canManage && documentState === "active";
        case "upload":
            return access.canUpload;
        case "create-category":
        case "manage-catalog":
        case "edit-category":
        case "delete-category":
            return access.canManage;
        case "recycle":
            return access.canRecycle && documentState === "active";
        case "restore":
            return access.canRecycle && documentState === "recycled";
    }
}

type RepositoryMediaDependencies = RepositoryAccessDependencies & {
    findDocument: (id: ObjectId) => Promise<unknown>;
};

const canonicalMediaDependencies: RepositoryMediaDependencies = {
    ...canonicalAccessDependencies,
    findDocument: async (_id) => {
        const { RepositoryDocuments } = await import("./db");
        return RepositoryDocuments.findOne({ _id });
    },
};

export function repositoryMediaMatchesDocument(media: PrivateMedia, document: RepositoryDocument): boolean {
    return (
        media.storageClass === "private" &&
        media.ownerType === "circle" &&
        media.resourceType === REPOSITORY_MEDIA_RESOURCE &&
        media.conversationId === undefined &&
        media.resourceId === document._id.toHexString() &&
        media.circleId === document.circleId &&
        media._id instanceof ObjectId &&
        media._id.toHexString() === document.mediaId &&
        media.size === document.size &&
        media.contentType === document.contentType &&
        media.originalName === document.originalFilename &&
        media.uploadedByDid === document.uploadedByDid
    );
}

export async function canReadRepositoryMedia(
    viewerDid: string,
    media: PrivateMedia,
    dependencies = canonicalMediaDependencies,
): Promise<boolean> {
    if (dependencies.isBackendEnabled?.() === false) return false;
    const resourceId = repositoryIdSchema.safeParse(media.resourceId);
    if (
        media.resourceType !== REPOSITORY_MEDIA_RESOURCE ||
        media.ownerType !== "circle" ||
        !(media._id instanceof ObjectId) ||
        !resourceId.success ||
        !repositoryIdSchema.safeParse(media.circleId).success
    ) {
        return false;
    }

    const documentId = new ObjectId(resourceId.data);
    const parsed = repositoryDocumentSchema.safeParse(await dependencies.findDocument(documentId));
    if (!parsed.success) return false;

    const document = parsed.data;
    if (!repositoryMediaMatchesDocument(media, document)) return false;
    return canAccessRepository(viewerDid, document.circleId, { action: "read", document }, dependencies);
}
