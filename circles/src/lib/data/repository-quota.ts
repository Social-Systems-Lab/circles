import type { Collection, Filter } from "mongodb";
import type { PrivateMedia } from "@/models/models";
import type { RepositoryDocument } from "@/models/repository";

export const REPOSITORY_DEFAULT_STORAGE_BYTES = 100 * 1024 * 1024;
export const REPOSITORY_MAX_BATCH_FILES = 5;
export const REPOSITORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const REPOSITORY_HOLD_MS = 15 * 60 * 1000;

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

export type RepositoryQuota = {
    _id: string;
    allowanceBytes?: number;
    chargedBytes: number;
    uploads: RepositoryUpload[];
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

export function createRepositoryQuotaStore(quotas: Collection<RepositoryQuota>) {
    const match = (upload: RepositoryUpload, phase: UploadPhase, expires?: { $lte: Date } | { $gt: Date }) => ({
        _id: upload.document.circleId,
        uploads: { $elemMatch: { attemptId: upload.attemptId, phase, ...(expires && { expiresAt: expires }) } },
    });

    async function get(circleId: string) {
        return quotas.findOne({ _id: circleId });
    }

    async function end(upload: RepositoryUpload, phase: UploadPhase, release: boolean, expires?: { $lte: Date }) {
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

    return {
        get,
        async getUsage(circleId: string) {
            return quotas.findOne<Pick<RepositoryQuota, "allowanceBytes" | "chargedBytes">>(
                { _id: circleId },
                { projection: { _id: 0, allowanceBytes: 1, chargedBytes: 1 } },
            );
        },
        async initialize(circleId: string) {
            try {
                await quotas.updateOne(
                    { _id: circleId },
                    { $setOnInsert: { chargedBytes: 0, uploads: [] } },
                    { upsert: true },
                );
            } catch (error) {
                if (!isDuplicateRepositoryKey(error)) throw error;
            }
        },
        async reserve(upload: RepositoryUpload) {
            const filter: Filter<RepositoryQuota> = {
                _id: upload.document.circleId,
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
        async expireHolds(circleId: string, now: Date) {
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
                }
            }
            return expired;
        },
    };
}
