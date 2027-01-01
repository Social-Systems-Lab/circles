import { ObjectId, type Collection } from "mongodb";
import type { Circle, Member, PrivateMedia } from "@/models/models";
import type { RepositoryDocument } from "@/models/repository";
import { isDuplicateRepositoryKey, type RepositoryUpload } from "./repository-quota";
import { createRepositoryMediaPublication } from "./repository-media-publication";

export const REPOSITORY_PUBLICATION_LEASE_MS = 30_000;
export const REPOSITORY_PUBLICATION_BUSY = "A Repository upload is being finalized. Retry this change in a moment.";

export const repositoryPublicationIdle = {
    repositoryPublishing: { $exists: false },
} as const;

type PublicationLease = {
    token: string;
    uploaderDid: string;
    documentId: ObjectId;
    mediaId: ObjectId;
    expiresAt: Date;
};

type StagedDocument = Omit<RepositoryDocument, "lifecycle"> & {
    lifecycle: { state: "staged" };
    publicationPending: {
        attemptId: string;
        token?: string;
        expiresAt?: Date;
        rejected?: boolean;
        repair?: boolean;
    };
};

export function createRepositoryPublication(
    circles: Collection<Circle>,
    members: Collection<Member>,
    documents: Collection<RepositoryDocument>,
    media: Collection<PrivateMedia>,
    now = () => new Date(),
) {
    // A staged row deliberately fails the public Repository document schema.
    // Its own write is the fence for both promotion and recovery on standalone MongoDB.
    const staged = documents as unknown as Collection<StagedDocument>;
    const mediaPublication = createRepositoryMediaPublication(media, now);
    const rejectedFilter = (upload: RepositoryUpload) =>
        ({
            _id: upload.document._id,
            circleId: upload.document.circleId,
            "lifecycle.state": "rejected",
            rejectedAttemptId: upload.attemptId,
        }) as const;
    const id = (circleId: string) => new ObjectId(circleId);
    const stageFilter = (upload: RepositoryUpload) =>
        ({
            _id: upload.document._id,
            circleId: upload.document.circleId,
            uploadedByDid: upload.document.uploadedByDid,
            uploadFingerprint: upload.document.uploadFingerprint,
            mediaId: upload.document.mediaId,
            "lifecycle.state": "staged",
            "publicationPending.attemptId": upload.attemptId,
        }) as const;

    async function release(circleId: string, lease: PublicationLease) {
        // Fence metadata first so a discarded stage can never race a late materialization.
        await mediaPublication.fence(lease);
        await staged.updateOne(
            { _id: lease.documentId, circleId, "publicationPending.token": lease.token },
            { $unset: { "publicationPending.token": "", "publicationPending.expiresAt": "" } },
        );
        await members.updateOne(
            { circleId, userDid: lease.uploaderDid, repositoryPublishing: lease.token },
            { $unset: { repositoryPublishing: "" } },
        );
        await circles.updateOne(
            { _id: id(circleId), "repositoryPublishing.token": lease.token },
            { $unset: { repositoryPublishing: "" } },
        );
    }

    async function recoverCircle(circleId: string) {
        const circle = await circles.findOne<{ repositoryPublishing: PublicationLease }>(
            { _id: id(circleId), "repositoryPublishing.expiresAt": { $lte: now() } },
            { projection: { repositoryPublishing: 1 } },
        );
        if (circle) await release(circleId, circle.repositoryPublishing);
    }

    return {
        recoverCircle,
        async recoverExpired() {
            const circlesWithExpiredLeases = await circles
                .find<{
                    _id: ObjectId;
                    repositoryPublishing: PublicationLease;
                }>(
                    { "repositoryPublishing.expiresAt": { $lte: now() } },
                    {
                        projection: { repositoryPublishing: 1 },
                        sort: { "repositoryPublishing.expiresAt": 1 },
                        limit: 25,
                    },
                )
                .toArray();
            for (const circle of circlesWithExpiredLeases) {
                await release(circle._id.toHexString(), circle.repositoryPublishing);
            }
        },
        getStage: (upload: RepositoryUpload) => staged.findOne(stageFilter(upload)),
        findRejection: (upload: RepositoryUpload) => documents.findOne(rejectedFilter(upload)),
        writeMedia: mediaPublication.write,
        canDiscardMedia: mediaPublication.canDiscard,
        retireMedia: mediaPublication.retire,
        async acquire(upload: RepositoryUpload, repair?: RepositoryDocument) {
            const document = upload.document;
            const circleId = document.circleId;
            await recoverCircle(circleId);
            const lease: PublicationLease = {
                token: new ObjectId().toHexString(),
                uploaderDid: document.uploadedByDid,
                documentId: document._id,
                mediaId: new ObjectId(document.mediaId),
                expiresAt: new Date(now().getTime() + REPOSITORY_PUBLICATION_LEASE_MS),
            };
            if (repair) {
                await documents.updateOne(
                    {
                        _id: document._id,
                        circleId,
                        mediaId: document.mediaId,
                        "lifecycle.state": "active",
                        publicationCommitted: { $exists: false },
                    },
                    {
                        $set: {
                            "lifecycle.state": "staged",
                            publicationPending: { attemptId: upload.attemptId, repair: true },
                        },
                    },
                );
            }
            try {
                const result = await staged.updateOne(
                    {
                        ...stageFilter(upload),
                        "publicationPending.rejected": { $ne: true },
                        $or: [
                            { "publicationPending.token": { $exists: false } },
                            { "publicationPending.expiresAt": { $lte: now() } },
                        ],
                    },
                    {
                        $setOnInsert: {
                            ...document,
                            lifecycle: { state: "staged" },
                            "publicationPending.attemptId": upload.attemptId,
                        },
                        $set: {
                            "publicationPending.token": lease.token,
                            "publicationPending.expiresAt": lease.expiresAt,
                        },
                    },
                    { upsert: true },
                );
                if (!result.matchedCount && !result.upsertedCount) return null;
                await mediaPublication.claim(upload, lease);
            } catch (error) {
                if (!isDuplicateRepositoryKey(error)) throw error;
                await release(circleId, lease);
                return null;
            }
            const result = await circles.updateOne(
                { _id: id(circleId), ...repositoryPublicationIdle, $expr: { $lt: ["$$NOW", lease.expiresAt] } },
                { $set: { repositoryPublishing: lease } },
            );
            if (result.matchedCount) return lease;
            await release(circleId, lease);
            return null;
        },
        async lockUploader(circleId: string, lease: PublicationLease) {
            const member = await members.findOneAndUpdate(
                {
                    circleId,
                    userDid: lease.uploaderDid,
                    repositoryPublishing: { $exists: false },
                    $expr: { $lt: ["$$NOW", lease.expiresAt] },
                },
                { $set: { repositoryPublishing: lease.token } },
                { projection: { _id: 1 } },
            );
            const circle = await circles.findOne(
                { _id: id(circleId), "repositoryPublishing.token": lease.token },
                { projection: { circleType: 1, did: 1 } },
            );
            if (!circle) return false;
            return !!member || (circle.circleType === "user" && circle.did === lease.uploaderDid);
        },
        async activate(upload: RepositoryUpload, lease: PublicationLease) {
            return (
                (
                    await documents.updateOne(
                        {
                            ...stageFilter(upload),
                            "publicationPending.token": lease.token,
                            "publicationPending.rejected": { $ne: true },
                            $expr: { $lt: ["$$NOW", "$publicationPending.expiresAt"] },
                        },
                        {
                            $set: { lifecycle: { state: "active" }, publicationCommitted: true },
                            $unset: { publicationPending: "" },
                        },
                    )
                ).modifiedCount === 1
            );
        },
        async reject(upload: RepositoryUpload, lease: PublicationLease) {
            return (
                (
                    await staged.updateOne(
                        {
                            ...stageFilter(upload),
                            "publicationPending.token": lease.token,
                            "publicationPending.repair": { $ne: true },
                            $expr: { $lt: ["$$NOW", "$publicationPending.expiresAt"] },
                        },
                        { $set: { "publicationPending.rejected": true } },
                    )
                ).modifiedCount === 1
            );
        },
        async retireRejectedStage(upload: RepositoryUpload) {
            // A rejected request ID remains consumed. A worker paused before staging cannot
            // re-create the stage once cleanup releases its reservation.
            const marker = {
                _id: upload.document._id,
                circleId: upload.document.circleId,
                lifecycle: { state: "rejected" },
                rejectedAttemptId: upload.attemptId,
            };
            await documents.replaceOne(
                {
                    _id: marker._id,
                    circleId: marker.circleId,
                    $or: [
                        rejectedFilter(upload),
                        {
                            ...stageFilter(upload),
                            "publicationPending.rejected": true,
                            "publicationPending.token": { $exists: false },
                        },
                    ],
                },
                marker as unknown as RepositoryDocument,
                { upsert: true },
            );
        },
        release,
    };
}

export async function recoverCircleRepositoryPublication(circleId: string) {
    const { Circles, Members, RepositoryDocuments, PrivateMediaCollection } = await import("./db");
    await createRepositoryPublication(Circles, Members, RepositoryDocuments, PrivateMediaCollection).recoverCircle(
        circleId,
    );
}

export async function clearStaleRepositoryMemberPublication(
    circles: Collection<Circle>,
    members: Collection<Member>,
    circleId: string,
    userDid: string,
    recover = recoverCircleRepositoryPublication,
) {
    const member = await members.findOne<{ repositoryPublishing?: string }>(
        { circleId, userDid },
        { projection: { repositoryPublishing: 1 } },
    );
    const token = member?.repositoryPublishing;
    if (!token) return;
    await recover(circleId);
    if (
        await circles.findOne(
            { _id: new ObjectId(circleId), "repositoryPublishing.token": token },
            { projection: { _id: 1 } },
        )
    )
        throw new Error(REPOSITORY_PUBLICATION_BUSY);
    await members.updateOne(
        { circleId, userDid, repositoryPublishing: token },
        { $unset: { repositoryPublishing: "" } },
    );
}
