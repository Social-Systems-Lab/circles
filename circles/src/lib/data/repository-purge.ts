import { ObjectId, type Collection, type Filter } from "mongodb";
import type { Circle, PrivateMedia } from "@/models/models";
import { REPOSITORY_MEDIA_RESOURCE, repositoryDocumentSchema, type RepositoryDocument } from "@/models/repository";
import { repositoryMediaMatchesDocument } from "./repository-access";
import { retireRepositoryMedia } from "./repository-media-publication";
import { RepositoryError, parseRepositoryId, type createRepositoryCatalog } from "./repository-catalog";
import { isValidPrivateMediaRecordStorage, repositoryPrivateObjects, requireRepositoryBucket } from "./private-media";
import {
    REPOSITORY_RETENTION_MS,
    type createRepositoryQuotaStore,
    type RepositoryPurgeReceipt,
} from "./repository-quota";

// The scrubbed ID prevents an old upload retry from republishing a permanently deleted document.
type PurgeTombstone = {
    _id: ObjectId;
    circleId: string;
    lifecycle: { state: "purged"; claimId: string; purgedAt: Date };
    quotaPendingBytes?: number;
};
type PurgeRecord = RepositoryDocument | PurgeTombstone;
const RETRY_DELAY_MS = 10 * 60_000;
const BATCH_SIZE = 10;

const purgeDeadline = (lifecycle: Extract<RepositoryDocument["lifecycle"], { state: "recycled" }>) =>
    Math.max(lifecycle.purgeAfter?.getTime() ?? 0, lifecycle.recycledAt.getTime() + REPOSITORY_RETENTION_MS);

export function createRepositoryPurge({
    documents,
    media,
    quota,
    catalog,
    findCircle,
    objects = repositoryPrivateObjects,
    now = () => new Date(),
}: {
    documents: Collection<RepositoryDocument>;
    media: Collection<PrivateMedia>;
    quota: ReturnType<typeof createRepositoryQuotaStore>;
    catalog: ReturnType<typeof createRepositoryCatalog>;
    findCircle: (id: ObjectId) => Promise<Pick<Circle, "_id"> | null>;
    objects?: Pick<typeof repositoryPrivateObjects, "discard">;
    now?: () => Date;
}) {
    // This collection also contains scrubbed IDs. The normal document schema intentionally rejects them.
    const records = documents as unknown as Collection<PurgeRecord>;

    function pendingReceipt(receipt: RepositoryPurgeReceipt) {
        return {
            _id: new ObjectId(receipt.documentId),
            "lifecycle.state": "purged" as const,
            "lifecycle.claimId": receipt.claimId,
            quotaPendingBytes: { $exists: true },
        };
    }

    async function settle(tombstone: PurgeTombstone) {
        if (tombstone.quotaPendingBytes === undefined) return true;
        const {
            circleId,
            lifecycle: { claimId },
        } = tombstone;
        const documentId = tombstone._id.toHexString();
        const ledger = await quota.get(circleId);
        if (!ledger) return false;
        const previous = ledger.purgeReceipt;
        let receipt = previous;
        if (previous?.documentId !== documentId || previous.claimId !== claimId) {
            // The preceding receipt can be rotated only after its tombstone no longer needs it.
            if (previous && (await records.findOne({ ...pendingReceipt(previous), circleId }))) return false;
            receipt = { token: new ObjectId().toHexString(), documentId, claimId, released: false };
            if (!(await quota.installPurgeReceipt(circleId, receipt, previous))) return false;
        }
        if (!receipt) return false;

        // Reread after acquiring the receipt. A stale worker must never release a finalized tombstone again.
        const filter = { ...pendingReceipt(receipt), circleId };
        const current = await records.findOne(filter);
        if (!current) return true;
        if (!("quotaPendingBytes" in current)) return false;
        const size = current.quotaPendingBytes;
        if (!Number.isSafeInteger(size) || size === undefined || size <= 0) return false;
        if (!receipt.released && !(await quota.releasePurged(circleId, receipt, size))) return false;
        await records.updateOne(filter, { $unset: { quotaPendingBytes: "", maintenanceAfter: "" } });
        return true;
    }

    function mediaScope(document: RepositoryDocument, object: Pick<PrivateMedia, "bucket" | "objectKey">) {
        return {
            _id: new ObjectId(document.mediaId),
            bucket: object.bucket,
            objectKey: object.objectKey,
            storageClass: "private" as const,
            resourceType: REPOSITORY_MEDIA_RESOURCE,
            ownerType: "circle" as const,
            resourceId: document._id.toHexString(),
            circleId: document.circleId,
            originalName: document.originalFilename,
            uploadedByDid: document.uploadedByDid,
            contentType: document.contentType,
            size: document.size,
        } as const;
    }

    function validMedia(record: PrivateMedia, document: RepositoryDocument) {
        return (
            record.bucket === requireRepositoryBucket() &&
            repositoryMediaMatchesDocument(record, document) &&
            isValidPrivateMediaRecordStorage(record)
        );
    }

    async function purge(record: PurgeRecord, automatic: boolean): Promise<boolean> {
        const circleId = parseRepositoryId(record.circleId);
        if ((await findCircle(new ObjectId(circleId)))?._id?.toString() !== circleId) return false;
        if (record.lifecycle.state === "purged") return settle(record as PurgeTombstone);

        const parsed = repositoryDocumentSchema.safeParse(record);
        if (!parsed.success || parsed.data.lifecycle.state === "active") return false;
        const document = parsed.data;
        const scope = { _id: document._id, circleId, mediaId: document.mediaId };
        const mediaId = new ObjectId(document.mediaId);
        let lifecycle = document.lifecycle;
        if (lifecycle.state === "recycled") {
            const date = now();
            if (automatic && purgeDeadline(lifecycle) > date.getTime()) return false;
            const linked = await media.findOne({ _id: mediaId, repositoryMediaRetired: { $ne: true } });
            if (!linked || !validMedia(linked, document)) return false;
            const claimed = {
                state: "purging" as const,
                recycledAt: lifecycle.recycledAt,
                recycledByDid: lifecycle.recycledByDid,
                purgeAfter: new Date(purgeDeadline(lifecycle)),
                claimedAt: date,
                claimId: new ObjectId().toHexString(),
                object: { bucket: linked.bucket, objectKey: linked.objectKey },
            };
            const result = await documents.updateOne(
                {
                    ...scope,
                    "lifecycle.state": "recycled",
                    "lifecycle.recycledAt": lifecycle.recycledAt,
                    "lifecycle.purgeAfter": lifecycle.purgeAfter ?? { $exists: false },
                    "lifecycle.recycleId": lifecycle.recycleId ?? { $exists: false },
                },
                { $set: { lifecycle: claimed, updatedAt: date } },
            );
            if (!result.modifiedCount) return false;
            lifecycle = claimed;
        }
        if (lifecycle.state !== "purging") return false;
        const claim = { ...scope, "lifecycle.state": "purging" as const, "lifecycle.claimId": lifecycle.claimId };
        const linked = await media.findOne({ _id: mediaId, repositoryMediaRetired: { $ne: true } });
        // Older claims can be adopted only while the full canonical media record still exists.
        const object = lifecycle.object ?? (linked && { bucket: linked.bucket, objectKey: linked.objectKey });
        if (!object || object.bucket !== requireRepositoryBucket()) return false;
        const canonical = mediaScope(document, object);
        if (
            (linked && (!validMedia(linked, document) || linked.objectKey !== object.objectKey)) ||
            !isValidPrivateMediaRecordStorage({ ...canonical, createdAt: document.createdAt })
        )
            return false;
        const ledger = await quota.get(circleId);
        if (
            !ledger ||
            !Number.isSafeInteger(ledger.chargedBytes) ||
            ledger.chargedBytes < document.size ||
            ledger.uploads.some((upload) => upload.document._id.equals(document._id))
        ) return false;
        if (await documents.findOne({ _id: { $ne: document._id }, mediaId: document.mediaId })) return false;
        if (await media.findOne({ _id: { $ne: mediaId }, bucket: object.bucket, objectKey: object.objectKey }))
            return false;

        if (!lifecycle.objectRemovedAt) {
            if (!linked) return false;
            await objects.discard(linked);
            const result = await documents.updateOne(claim, {
                $set: { "lifecycle.object": object, "lifecycle.objectRemovedAt": now() },
            });
            if (!result.matchedCount) return false;
        }

        await retireRepositoryMedia(media, mediaId, [{ ...canonical, conversationId: { $exists: false } }]);
        const tombstone: PurgeTombstone = {
            _id: document._id,
            circleId,
            lifecycle: { state: "purged", claimId: lifecycle.claimId, purgedAt: now() },
            quotaPendingBytes: document.size,
        };
        const replaced = await records.replaceOne(claim, tombstone);
        if (!replaced.modifiedCount) return false;
        return settle(tombstone);
    }

    return {
        async permanentlyDelete(viewer: string, circleId: string, id: unknown) {
            await catalog.guard(viewer, circleId, { action: "manage-recycle-bin" });
            const filter = { _id: new ObjectId(parseRepositoryId(id)), circleId };
            const record = await records.findOne(filter);
            if (!record || record.lifecycle.state === "active") throw new RepositoryError();
            try {
                if (await purge(record, false)) return { status: "deleted" as const };
            } catch {
                // Return neutral pending status without leaking storage details.
            }
            const current = await records.findOne(filter);
            return {
                status:
                    current?.lifecycle.state === "purged" && !("quotaPendingBytes" in current)
                        ? ("deleted" as const)
                        : ("pending" as const),
            };
        },
        async runBatch() {
            const date = now();
            const ready: Filter<PurgeRecord> = {
                $and: [
                    { $or: [{ maintenanceAfter: { $exists: false } }, { maintenanceAfter: { $lte: date } }] },
                    {
                        $or: [
                            {
                                "lifecycle.state": "recycled",
                                "lifecycle.recycledAt": { $lte: new Date(date.getTime() - REPOSITORY_RETENTION_MS) },
                                $or: [
                                    { "lifecycle.purgeAfter": { $lte: date } },
                                    { "lifecycle.purgeAfter": { $exists: false } },
                                ],
                            },
                            { "lifecycle.state": "purging" },
                            { "lifecycle.state": "purged", quotaPendingBytes: { $exists: true } },
                        ],
                    },
                ],
            };
            const candidates = await records
                .find(ready)
                .sort({ maintenanceAfter: 1, _id: 1 })
                .limit(BATCH_SIZE)
                .toArray();
            let deleted = 0;
            for (const record of candidates) {
                try {
                    if (await purge(record, true)) {
                        deleted += 1;
                        continue;
                    }
                } catch {
                    // The durable claim or accounting tombstone remains safe to resume.
                }
                // Recheck eligibility atomically: another worker may have settled the tombstone.
                await records.updateOne(
                    { ...ready, _id: record._id, circleId: record.circleId },
                    { $set: { maintenanceAfter: new Date(date.getTime() + RETRY_DELAY_MS) } },
                );
            }
            return { examined: candidates.length, deleted, pending: candidates.length - deleted };
        },
    };
}
