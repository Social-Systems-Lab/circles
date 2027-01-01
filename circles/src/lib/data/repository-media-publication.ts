import type { Collection, Filter, ObjectId } from "mongodb";
import type { PrivateMedia } from "@/models/models";
import type { RepositoryUpload } from "./repository-quota";

type MediaLease = {
    token: string;
    expiresAt: Date;
    mediaId: ObjectId;
};

export type RepositoryMediaRow = Partial<Omit<PrivateMedia, "_id">> & {
    _id: ObjectId;
    repositoryMediaClaim?: { attemptId: string; token?: string; expiresAt?: Date };
    repositoryMediaRetired?: true;
};

export function repositoryMediaIdentity(record: PrivateMedia): Filter<RepositoryMediaRow> {
    return {
        _id: record._id,
        storageClass: record.storageClass,
        bucket: record.bucket,
        objectKey: record.objectKey,
        ownerType: record.ownerType,
        circleId: record.circleId,
        resourceType: record.resourceType,
        resourceId: record.resourceId,
        uploadedByDid: record.uploadedByDid,
        originalName: record.originalName,
        contentType: record.contentType,
        size: record.size,
        conversationId: { $exists: false },
    };
}

function reservedSlot(attemptId: string): Filter<RepositoryMediaRow> {
    return { storageClass: { $exists: false }, "repositoryMediaClaim.attemptId": attemptId };
}

export async function retireRepositoryMedia(
    media: Collection<PrivateMedia>,
    mediaId: ObjectId,
    allowed: Filter<RepositoryMediaRow>[],
) {
    // Keep only the ID so a delayed slot upsert cannot recreate this media record.
    await (media as unknown as Collection<RepositoryMediaRow>).replaceOne(
        { _id: mediaId, $or: [{ repositoryMediaRetired: true }, ...allowed] },
        { repositoryMediaRetired: true },
        { upsert: true },
    );
}

export function createRepositoryMediaPublication(media: Collection<PrivateMedia>, now: () => Date) {
    const rows = media as unknown as Collection<RepositoryMediaRow>;
    return {
        async claim(upload: RepositoryUpload, lease: MediaLease) {
            // The slot carries no media identity until a worker with a live lease writes it.
            await rows.updateOne(
                {
                    _id: lease.mediaId,
                    repositoryMediaRetired: { $ne: true },
                    $and: [
                        { $or: [reservedSlot(upload.attemptId), repositoryMediaIdentity(upload.media)] },
                        {
                            $or: [
                                { "repositoryMediaClaim.token": { $exists: false } },
                                { "repositoryMediaClaim.expiresAt": { $lte: now() } },
                            ],
                        },
                    ],
                },
                {
                    $set: {
                        repositoryMediaClaim: {
                            attemptId: upload.attemptId,
                            token: lease.token,
                            expiresAt: lease.expiresAt,
                        },
                    },
                },
                { upsert: true },
            );
        },
        async fence(lease: MediaLease) {
            if (!lease.mediaId) return;
            await rows.updateOne(
                { _id: lease.mediaId, "repositoryMediaClaim.token": lease.token },
                {
                    $unset: { "repositoryMediaClaim.token": "", "repositoryMediaClaim.expiresAt": "" },
                },
            );
        },
        async write(upload: RepositoryUpload, lease: MediaLease) {
            const { _id, ...metadata } = upload.media;
            const result = await rows.updateOne(
                {
                    _id,
                    repositoryMediaRetired: { $ne: true },
                    "repositoryMediaClaim.attemptId": upload.attemptId,
                    "repositoryMediaClaim.token": lease.token,
                    $expr: { $lt: ["$$NOW", "$repositoryMediaClaim.expiresAt"] },
                },
                { $set: metadata },
            );
            return result.matchedCount === 1;
        },
        async canDiscard(upload: RepositoryUpload) {
            const record = await rows.findOne({ _id: upload.media._id });
            if (!record || record.repositoryMediaRetired === true) return true;
            return !!(await rows.findOne(
                {
                    _id: upload.media._id,
                    $or: [reservedSlot(upload.attemptId), repositoryMediaIdentity(upload.media)],
                },
                { projection: { _id: 1 } },
            ));
        },
        retire: (upload: RepositoryUpload) =>
            retireRepositoryMedia(media, upload.media._id, [
                reservedSlot(upload.attemptId),
                repositoryMediaIdentity(upload.media),
            ]),
    };
}
