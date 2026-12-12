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

const canonicalAccessDependencies: RepositoryAccessDependencies = {
    isBackendEnabled: () => process.env.REPOSITORY_BACKEND_ENABLED === "true",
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

// Callers supply the authenticated DID and persisted targets. Use this policy for both catalog and byte access.
export async function canAccessRepository(
    viewerDid: string | undefined,
    circleId: string,
    operation: RepositoryOperation,
    dependencies = canonicalAccessDependencies,
): Promise<boolean> {
    if (!viewerDid || dependencies.isBackendEnabled?.() === false || !repositoryIdSchema.safeParse(circleId).success) {
        return false;
    }
    if ("document" in operation && operation.document?.circleId !== circleId) return false;
    if ("category" in operation && operation.category?.circleId !== circleId) return false;

    const circle = await dependencies.findCircle(circleId);
    if (
        !circle ||
        circle._id?.toString() !== circleId ||
        !Array.isArray(circle.enabledModules) ||
        !circle.enabledModules.includes("repository")
    ) {
        return false;
    }
    if (circle.circleType !== undefined && !circleTypeSchema.safeParse(circle.circleType).success) return false;
    if (circle.visibility !== undefined && !circleVisibilitySchema.safeParse(circle.visibility).success) return false;
    if (circle.circleType === "user" && circle.visibility === "secret") return false;

    // Repository lifecycle applies to all circles, including personal profiles.
    const lifecycle = { moderationStatus: circle.moderationStatus };
    if (
        lifecycle.moderationStatus !== undefined &&
        !circleModerationStatusSchema.safeParse(lifecycle.moderationStatus).success
    ) {
        return false;
    }
    if (!canReadCircleByLifecycle(lifecycle)) return false;
    const readOnly = ["list", "read", "storage-usage", "list-recycled"].includes(operation.action);
    if (!readOnly && !canWriteCircleByLifecycle(lifecycle)) {
        return false;
    }

    const member = await dependencies.findMember(viewerDid, circleId);
    const isMember = member?.userDid === viewerDid && member.circleId === circleId;
    const profileOwner = circle.circleType === "user" && circle.did === viewerDid;
    if ((!isMember && !profileOwner) || !evaluateCircleVisibilityAccess({ circle, viewerDid, isMember }).canRead) {
        return false;
    }
    if (
        !isCirclePublished(circle) &&
        !profileOwner &&
        circle.createdBy !== viewerDid &&
        !(await dependencies.canEditAbout?.(viewerDid, circleId))
    ) {
        return false;
    }

    const documentState = "document" in operation ? operation.document.lifecycle?.state : undefined;
    const groups = isMember && Array.isArray(member.userGroups) ? member.userGroups : [];
    const administrator = profileOwner || groups.includes("admins");
    const canManage = administrator || groups.includes("moderators");
    switch (operation.action) {
        case "list":
            return true;
        case "storage-usage":
        case "list-recycled":
        case "manage-recycle-bin":
        case "reconcile-uploads":
            return administrator;
        case "read":
            return documentState === "active";
        case "edit":
            return canManage && documentState === "active";
        case "upload":
        case "create-category":
        case "manage-catalog":
        case "edit-category":
        case "delete-category":
            return canManage;
        case "recycle":
            return administrator && documentState === "active";
        case "restore":
            return administrator && documentState === "recycled";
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
