import { ObjectId, type Collection, type Filter } from "mongodb";
import type { PrivateMedia } from "@/models/models";
import { REPOSITORY_MEDIA_RESOURCE, type RepositoryDocument } from "@/models/repository";

export const REPOSITORY_DEFAULT_STORAGE_BYTES = 100 * 1024 * 1024;
export const REPOSITORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const REPOSITORY_HOLD_MS = 15 * 60 * 1000;
const CIRCLE_DELETION_RETRY_MS = 60_000;
const MAX_CATEGORY_CREATIONS = 32;
export const MAX_DELETION_WORKERS = 32;
const UNTRACKED_DELETION_WORKER = "untracked";
export const REPOSITORY_STORAGE_RECONCILIATION_REQUIRED = "Repository storage requires reconciliation.";

// Pending entries live inside a MongoDB document with a 16 MiB limit.
const MAX_PENDING_UPLOADS = 256;

type UploadPhase = "held" | "writing" | "stored" | "publishing" | "discarding";

export type RepositoryUpload = {
    attemptId: string;
    phase: UploadPhase;
    expiresAt: Date;
    checksum: string;
    document: RepositoryDocument;
    media: PrivateMedia;
};

export type RepositoryPurgeReceipt = {
    token: string;
    documentId: string;
    claimId: string;
    released: boolean;
};

export type RepositoryQuota = {
    _id: string;
    allowanceBytes?: number;
    chargedBytes: number;
    uploads: RepositoryUpload[];
    purgeReceipt?: RepositoryPurgeReceipt;
    circleDeletion?: { token: string; retryAfter: Date; workers?: string[] };
    categoryCreations?: ObjectId[];
    reconciliation?: { nextAt: Date; cursor?: string };
};

export function isDuplicateRepositoryKey(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

// An administrator-controlled server record supplies the allowance. Browser actions never change it.
const allowanceExpression = { $ifNull: ["$allowanceBytes", REPOSITORY_DEFAULT_STORAGE_BYTES] };

export function repositoryStorageUsage(
    quota: Pick<RepositoryQuota, "allowanceBytes" | "chargedBytes"> | null,
    activeBytes: number,
    recycledBytes: number,
) {
    const allowanceBytes = quota?.allowanceBytes ?? REPOSITORY_DEFAULT_STORAGE_BYTES;
    const documentBytes = activeBytes + recycledBytes;
    const chargedBytes = quota?.chargedBytes ?? 0;
    return {
        allowanceBytes,
        activeBytes,
        recycledBytes,
        reservedBytes: Math.max(0, chargedBytes - documentBytes),
        availableBytes: Math.max(0, allowanceBytes - Math.max(chargedBytes, documentBytes)),
    };
}

export function repositoryMediaScope(circleId: string): Filter<PrivateMedia> {
    const id = new ObjectId(circleId).toHexString();
    return {
        $or: [
            { circleId: id, resourceType: REPOSITORY_MEDIA_RESOURCE },
            { objectKey: { $regex: `^circle/${id}/repository/` } },
        ],
    };
}

export function createRepositoryQuotaStore(
    quotas: Collection<RepositoryQuota>,
    documents: Collection<RepositoryDocument>,
    media: Collection<PrivateMedia>,
) {
    const match = (upload: RepositoryUpload, phase: UploadPhase, expires?: { $lte: Date } | { $gt: Date }) => ({
        _id: upload.document.circleId,
        uploads: { $elemMatch: {
            attemptId: upload.attemptId, "document._id": upload.document._id, phase,
            ...(expires && { expiresAt: expires }),
        } },
    });

    async function get(circleId: string) {
        return quotas.findOne({ _id: circleId });
    }

    async function end(upload: RepositoryUpload, phase: UploadPhase, release: boolean, expires?: { $lte: Date }) {
        if (release && (!Number.isSafeInteger(upload.document.size) || upload.document.size <= 0)) return false;
        const filter = {
            ...match(upload, phase, expires),
            ...(release && { chargedBytes: { $gte: upload.document.size } }),
        };
        const result = await quotas.updateOne(filter, {
            $pull: { uploads: { attemptId: upload.attemptId, phase } },
            ...(release && { $inc: { chargedBytes: -upload.document.size } }),
        });
        return result.modifiedCount === 1;
    }

    async function initialize(circleId: string) {
        if (await get(circleId)) return true;
        const [document, linkedMedia] = await Promise.all([
            documents.findOne({ circleId }, { projection: { _id: 1 } }),
            media.findOne(repositoryMediaScope(circleId), { projection: { _id: 1 } }),
        ]);
        if (document || linkedMedia) {
            // Normal writers reserve against a ledger before making any artifact. A concurrent
            // initializer may already have created that ledger. Existing data alone cannot create one.
            return Boolean(await get(circleId));
        }
        try {
            await quotas.updateOne(
                { _id: circleId },
                { $setOnInsert: { chargedBytes: 0, uploads: [] } },
                { upsert: true },
            );
        } catch (error) {
            if (!isDuplicateRepositoryKey(error)) throw error;
            return Boolean(await get(circleId));
        }
        return true;
    }

    return {
        get,
        async getUsage(circleId: string) {
            return quotas.findOne<Pick<RepositoryQuota, "allowanceBytes" | "chargedBytes">>(
                { _id: circleId },
                { projection: { _id: 0, allowanceBytes: 1, chargedBytes: 1 } },
            );
        },
        initialize,
        async beginCategoryCreation(circleId: string, categoryId: ObjectId) {
            if (!(await initialize(circleId))) return "reconciliation" as const;
            const result = await quotas.updateOne(
                {
                    _id: circleId,
                    circleDeletion: { $exists: false },
                    [`categoryCreations.${MAX_CATEGORY_CREATIONS - 1}`]: { $exists: false },
                },
                { $addToSet: { categoryCreations: categoryId } },
            );
            return result.matchedCount === 1;
        },
        async finishCategoryCreation(circleId: string, categoryId: ObjectId) {
            await quotas.updateOne({ _id: circleId }, { $pull: { categoryCreations: categoryId } });
        },
        async claimCircleDeletion(circleId: string, date: Date) {
            if (!(await initialize(circleId))) return "reconciliation" as const;
            const ledger = await get(circleId);
            if (
                !ledger ||
                ledger.chargedBytes !== 0 ||
                !Array.isArray(ledger.uploads) ||
                ledger.uploads.length ||
                (ledger.purgeReceipt && ledger.purgeReceipt.released !== true)
            )
                return "obligations" as const;
            const existing = ledger.circleDeletion;
            if (ledger.categoryCreations?.length) return "category-creation" as const;
            if ((existing?.workers?.length ?? 0) >= MAX_DELETION_WORKERS) return "worker-cap" as const;
            if (existing && !(existing.retryAfter <= date)) return "busy" as const;

            const token = new ObjectId().toHexString();
            const retryAfter = new Date(date.getTime() + CIRCLE_DELETION_RETRY_MS);
            const result = await quotas.updateOne(
                {
                    _id: circleId,
                    $expr: { $eq: ["$chargedBytes", 0] },
                    uploads: { $size: 0 },
                    "categoryCreations.0": { $exists: false },
                    [`circleDeletion.workers.${MAX_DELETION_WORKERS - 1}`]: { $exists: false },
                    $or: [{ purgeReceipt: { $exists: false } }, { "purgeReceipt.released": true }],
                    ...(existing ? { "circleDeletion.token": existing.token } : { circleDeletion: { $exists: false } }),
                },
                {
                    $set: existing
                        ? {
                              "circleDeletion.token": token,
                              "circleDeletion.retryAfter": retryAfter,
                              // Older claims did not record whether their worker reached destructive operations.
                              ...(!Array.isArray(existing.workers) && {
                                  "circleDeletion.workers": [UNTRACKED_DELETION_WORKER],
                              }),
                          }
                        : { circleDeletion: { token, retryAfter, workers: [] } },
                },
            );
            return result.matchedCount === 1 ? { token } : ("changed" as const);
        },
        async enterCircleDeletion(circleId: string, token: string) {
            const result = await quotas.updateOne(
                {
                    _id: circleId,
                    "circleDeletion.token": token,
                    "circleDeletion.workers": { $type: "array" },
                    [`circleDeletion.workers.${MAX_DELETION_WORKERS - 1}`]: { $exists: false },
                },
                { $addToSet: { "circleDeletion.workers": token } },
            );
            return result.modifiedCount === 1;
        },
        async abandonCircleDeletion(circleId: string, token: string) {
            await quotas.updateOne(
                { _id: circleId, "circleDeletion.workers": token },
                { $pull: { "circleDeletion.workers": token } },
            );
            await quotas.updateOne(
                { _id: circleId, "circleDeletion.token": token, "circleDeletion.workers": { $size: 0 } },
                { $unset: { circleDeletion: "" } },
            );
        },
        async resumeCircleUploads(circleId: string) {
            const result = await quotas.updateOne(
                { _id: circleId, "circleDeletion.workers": { $size: 0 } },
                { $unset: { circleDeletion: "" } },
            );
            if (result.modifiedCount) return true;
            return !(await get(circleId))?.circleDeletion;
        },
        async reserve(upload: RepositoryUpload) {
            const filter: Filter<RepositoryQuota> = {
                _id: upload.document.circleId,
                circleDeletion: { $exists: false },
                "uploads.document._id": { $ne: upload.document._id },
                ["uploads." + (MAX_PENDING_UPLOADS - 1)]: { $exists: false },
                chargedBytes: { $gte: 0, $lte: Number.MAX_SAFE_INTEGER },
                $expr: {
                    $and: [
                        { $isNumber: allowanceExpression },
                        { $lte: [allowanceExpression, Number.MAX_SAFE_INTEGER] },
                        { $lte: [{ $add: ["$chargedBytes", upload.document.size] }, allowanceExpression] },
                    ],
                },
            };
            const result = await quotas.updateOne(filter, {
                $inc: { chargedBytes: upload.document.size },
                $push: { uploads: upload },
            });
            return result.modifiedCount === 1;
        },
        async transition(upload: RepositoryUpload, from: UploadPhase, to: UploadPhase, now?: Date) {
            const result = await quotas.updateOne(match(upload, from, now && { $gt: now }), {
                $set: { "uploads.$.phase": to },
            });
            return result.modifiedCount === 1;
        },
        releaseHold: (upload: RepositoryUpload) => end(upload, "held", true),
        complete: (upload: RepositoryUpload) => end(upload, "publishing", false),
        releaseDiscarded: (upload: RepositoryUpload) => end(upload, "discarding", true),
        async installPurgeReceipt(circleId: string, receipt: RepositoryPurgeReceipt, previous?: RepositoryPurgeReceipt) {
            const filter = previous ? { "purgeReceipt.token": previous.token } : { purgeReceipt: { $exists: false } };
            return (await quotas.updateOne({ _id: circleId, ...filter }, { $set: { purgeReceipt: receipt } })).modifiedCount === 1;
        },
        async releasePurged(circleId: string, receipt: RepositoryPurgeReceipt, size: number) {
            const result = await quotas.updateOne({
                _id: circleId,
                "purgeReceipt.token": receipt.token,
                "purgeReceipt.released": false,
                chargedBytes: { $gte: size, $lte: Number.MAX_SAFE_INTEGER },
                "uploads.document._id": { $ne: new ObjectId(receipt.documentId) },
            }, {
                $inc: { chargedBytes: -size },
                $set: { "purgeReceipt.released": true },
            });
            return result.modifiedCount === 1;
        },
        async claimUploadCheck(now: Date, nextAt: Date) {
            return quotas.findOneAndUpdate({
                _id: { $regex: /^[0-9a-f]{24}$/ },
                "uploads.expiresAt": { $lte: now },
                $or: [{ "reconciliation.nextAt": { $exists: false } }, { "reconciliation.nextAt": { $lte: now } }],
            }, { $set: { "reconciliation.nextAt": nextAt } }, {
                sort: { "reconciliation.nextAt": 1, _id: 1 },
                returnDocument: "before",
            });
        },
        async saveUploadCursor(circleId: string, nextAt: Date, cursor?: string) {
            await quotas.updateOne({ _id: circleId, "reconciliation.nextAt": nextAt },
                cursor ? { $set: { "reconciliation.cursor": cursor } } : { $unset: { "reconciliation.cursor": "" } });
        },
        async expireHolds(circleId: string, now: Date, limit = MAX_PENDING_UPLOADS) {
            const quota = await get(circleId);
            let expired = 0;
            for (const upload of quota?.uploads ?? []) {
                // Only a hold that has never started a PUT can expire by time alone.
                if (
                    upload.phase === "held" &&
                    upload.expiresAt <= now &&
                    (await end(upload, "held", true, { $lte: now }))
                ) {
                    expired += 1;
                    if (expired >= limit) break;
                }
            }
            return expired;
        },
    };
}
