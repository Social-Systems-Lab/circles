import { createHash } from "node:crypto";
import { ObjectId, type Collection } from "mongodb";
import { z } from "zod";
import type { PrivateMedia } from "@/models/models";
import { repositoryDocumentSchema, repositoryIdSchema, type RepositoryDocument } from "@/models/repository";
import {
    prepareRepositoryPrivateMedia,
    repositoryPrivateObjects,
    isValidPrivateMediaRecordStorage,
    requireRepositoryBucket,
} from "./private-media";
import { repositoryMediaMatchesDocument } from "./repository-access";
import { REPOSITORY_MAX_FILE_BYTES, validateRepositoryFile } from "./repository-file-policy";
import { getRepositoryDefaultTitle } from "./repository-file-types";
import { createRepositoryCatalog, RepositoryError, repositoryDescription, repositoryTitle } from "./repository-catalog";
import {
    createRepositoryQuotaStore,
    isDuplicateRepositoryKey,
    repositoryStorageUsage,
    REPOSITORY_HOLD_MS,
    type RepositoryUpload,
} from "./repository-quota";

const uploadInput = z.strictObject({
    requestId: z.uuid(),
    title: repositoryTitle.optional(),
    description: repositoryDescription.optional(),
    categoryId: repositoryIdSchema.optional(),
});
const unavailableUpload = () => new RepositoryError("Upload pending or unavailable. Retry with the same request ID.");

function hash(value: string | Buffer) {
    return createHash("sha256").update(value).digest("hex");
}

export function readRepositoryUploadForm(data: FormData) {
    if (!(data instanceof FormData)) throw new RepositoryError("Invalid Repository upload.");
    const values: Record<string, unknown> = Object.create(null);
    let file: File | undefined;
    let fields = 0;
    for (const [key, value] of data) {
        fields += 1;
        if (fields > 5) throw new RepositoryError("Invalid Repository upload.");
        if (key === "file" && !file && value instanceof File) {
            file = value;
        } else if (
            ["requestId", "title", "description", "categoryId"].includes(key) &&
            typeof value === "string" &&
            !Object.hasOwn(values, key)
        ) {
            values[key] = value;
        } else {
            throw new RepositoryError("Invalid Repository upload.");
        }
    }
    if (!file) throw new RepositoryError("Invalid Repository upload.");
    return { file, values };
}

export function createRepositoryUploads({
    catalog,
    quota,
    documents,
    media,
    objects = repositoryPrivateObjects,
    now = () => new Date(),
}: {
    catalog: ReturnType<typeof createRepositoryCatalog>;
    quota: ReturnType<typeof createRepositoryQuotaStore>;
    documents: Collection<RepositoryDocument>;
    media: Collection<PrivateMedia>;
    objects?: typeof repositoryPrivateObjects;
    now?: () => Date;
}) {
    async function storedMediaMatches(prepared: RepositoryUpload, document = prepared.document) {
        const record = await media.findOne({ _id: new ObjectId(document.mediaId) });
        return Boolean(
            record &&
                isValidPrivateMediaRecordStorage(record) &&
                repositoryMediaMatchesDocument(record, document) &&
                record.bucket === prepared.media.bucket &&
                record.objectKey === prepared.media.objectKey,
        );
    }

    function verifyAttempt(upload: RepositoryUpload, circleId: string) {
        if (
            !repositoryDocumentSchema.safeParse(upload.document).success ||
            upload.document.circleId !== circleId || upload.document.lifecycle.state !== "active" ||
            !repositoryIdSchema.safeParse(upload.attemptId).success || !/^[0-9a-f]{64}$/.test(upload.checksum) ||
            !repositoryMediaMatchesDocument(upload.media, upload.document) ||
            !isValidPrivateMediaRecordStorage(upload.media) || upload.media.bucket !== requireRepositoryBucket()
        ) throw unavailableUpload();
    }

    async function discard(upload: RepositoryUpload) {
        // Only acknowledged PUTs can reach discarding. Refuse cleanup of any linked or aliased object.
        if (await documents.findOne({ $or: [{ _id: upload.document._id }, { mediaId: upload.document.mediaId }] }) ||
            await media.findOne({ $or: [{ _id: upload.media._id },
                { bucket: upload.media.bucket, objectKey: upload.media.objectKey }] })) throw unavailableUpload();
        await objects.discard(upload.media);
        if (!(await quota.releaseDiscarded(upload))) throw unavailableUpload();
    }

    async function publish(upload: RepositoryUpload) {
        const document = upload.document;
        if (!(await objects.matches(upload.media, upload.checksum))) throw unavailableUpload();
        await catalog.guard(document.uploadedByDid, document.circleId, { action: "upload" });
        const current = await documents.findOne({ _id: document._id });
        if (current && (
            current.circleId !== document.circleId || current.mediaId !== document.mediaId ||
            current.uploadFingerprint !== document.uploadFingerprint || current.lifecycle.state !== "active"
        )) throw unavailableUpload();

        try {
            await media.insertOne(upload.media);
        } catch (error) {
            if (!isDuplicateRepositoryKey(error)) throw error;
        }
        if (!(await storedMediaMatches(upload))) throw unavailableUpload();
        await catalog.guard(document.uploadedByDid, document.circleId, { action: "upload" });

        try {
            await documents.insertOne(document);
        } catch (error) {
            if (!isDuplicateRepositoryKey(error)) throw error;
            const existing = await documents.findOne({ _id: document._id, circleId: document.circleId });
            if (
                !existing ||
                existing.uploadedByDid !== document.uploadedByDid ||
                existing.uploadFingerprint !== document.uploadFingerprint ||
                existing.mediaId !== document.mediaId
            ) {
                throw unavailableUpload();
            }
        }
        // The record remains readable after a category is removed, even if reference cleanup needs a retry.
        await catalog.clearDeletedCategory(document);
        await quota.complete(upload);
        return { id: document._id.toHexString() };
    }

    async function finish(upload: RepositoryUpload, allowDiscard = true) {
        const { uploadedByDid, circleId } = upload.document;
        try {
            await catalog.guard(uploadedByDid, circleId, { action: "upload" });
        } catch (error) {
            if (
                allowDiscard && error instanceof RepositoryError &&
                upload.phase === "stored" &&
                (await quota.transition(upload, "stored", "discarding"))
            ) {
                await discard(upload);
            }
            throw error;
        }

        if (upload.phase === "writing") {
            // A negative stat cannot fence a PUT from an interrupted or stalled request.
            if (!(await objects.matches(upload.media, upload.checksum))) throw unavailableUpload();
            if (!(await quota.transition(upload, "writing", "publishing"))) throw unavailableUpload();
        } else if (upload.phase === "stored") {
            if (!(await quota.transition(upload, "stored", "publishing"))) throw unavailableUpload();
        } else if (upload.phase !== "publishing") {
            throw unavailableUpload();
        }

        return publish(upload);
    }

    async function existingDocument(circleId: string, id: ObjectId, viewer: string, fingerprint: string) {
        const existing = await documents.findOne({ circleId, _id: id });
        if (!existing) return null;
        if (existing.uploadFingerprint !== fingerprint || existing.uploadedByDid !== viewer) {
            throw new RepositoryError("This upload request ID is already in use.");
        }
        // A replay never republishes a recycled document or returns its metadata.
        await catalog.get(viewer, circleId, id.toHexString());
        const reservation = (await quota.get(circleId))?.uploads.find(
            (entry) =>
                entry.document._id.equals(id) &&
                entry.document.mediaId === existing.mediaId &&
                entry.phase === "publishing",
        );
        if (reservation) await quota.complete(reservation);
        return { id: id.toHexString() };
    }

    async function recover(circleId: string, after?: string, automatic = false) {
        const date = now();
        const limit = automatic ? 10 : 25;
        const expired = await quota.expireHolds(circleId, date, automatic ? limit : undefined);
        const ledger = await quota.get(circleId);
        const pending = (ledger?.uploads ?? [])
            .filter((upload) => upload.phase !== "held" && (!automatic || upload.expiresAt <= date) &&
                (!after || upload.attemptId > after))
            .sort((a, b) => a.attemptId.localeCompare(b.attemptId));
        const candidates = pending.slice(0, limit);
        let recovered = 0;
        for (const upload of candidates) {
            try {
                verifyAttempt(upload, circleId);
                if (upload.phase === "discarding") {
                    await discard(upload);
                } else if (upload.phase === "publishing") {
                    const committed = await documents.findOne({
                        _id: upload.document._id,
                        circleId,
                        mediaId: upload.document.mediaId,
                        uploadFingerprint: upload.document.uploadFingerprint,
                    });
                    if (committed && (await storedMediaMatches(upload, committed))) {
                        if (!(await objects.matches(upload.media, upload.checksum))) continue;
                        await quota.complete(upload);
                    } else {
                        await finish(upload, false);
                    }
                } else {
                    await finish(upload, false);
                }
                recovered += 1;
            } catch {
                // Unresolved attempts keep their charge. Continue to the next attempt.
            }
        }
        return {
            expired,
            recovered,
            remaining: (await quota.get(circleId))?.uploads.length ?? 0,
            ...(pending.length > candidates.length && { nextCursor: candidates.at(-1)?.attemptId }),
        };
    }

    return {
        async upload(viewer: string | undefined, circleId: string, file: File, value: unknown) {
            const actor = await catalog.guard(viewer, circleId, { action: "upload" });
            const input = uploadInput.safeParse(value);
            if (!input.success || !(file instanceof File) || file.size < 1 || file.size > REPOSITORY_MAX_FILE_BYTES) {
                throw new RepositoryError("Invalid upload or file exceeds 25 MiB.");
            }
            const bytes = Buffer.from(await file.arrayBuffer());
            const validated = await validateRepositoryFile(file.name, bytes, file.type);
            if (!validated) throw new RepositoryError("Invalid or unsupported Repository file.");
            const checksum = hash(bytes);
            const requestId = input.data.requestId.toLowerCase();
            const id = new ObjectId(hash(JSON.stringify([circleId, actor, requestId])).slice(0, 24));
            const title = input.data.title ?? getRepositoryDefaultTitle(file.name);
            const fingerprint = hash(
                JSON.stringify([
                    checksum,
                    file.name,
                    validated.contentType,
                    title,
                    input.data.description,
                    input.data.categoryId,
                ]),
            );

            const existing = await existingDocument(circleId, id, actor, fingerprint);
            if (existing) return existing;
            await quota.expireHolds(circleId, now());
            const ledger = await quota.get(circleId);
            let upload = ledger?.uploads.find((entry) => entry.document._id.equals(id));

            if (upload) {
                if (upload.document.uploadFingerprint !== fingerprint) {
                    throw new RepositoryError("This upload request ID is already in use.");
                }
            } else {
                await catalog.requireCategory(circleId, input.data.categoryId);
                if (!ledger) {
                    if (await documents.findOne({ circleId }, { projection: { _id: 1 } })) {
                        // Another uploader may have initialized the ledger since our first read.
                        if (!(await quota.get(circleId)))
                            throw new RepositoryError("Repository storage requires reconciliation.");
                    }
                    await quota.initialize(circleId);
                }
                const date = now();
                const document = repositoryDocumentSchema.parse({
                    _id: id,
                    circleId,
                    mediaId: new ObjectId().toHexString(),
                    uploadedByDid: actor,
                    title,
                    originalFilename: file.name,
                    ...(input.data.description !== undefined && { description: input.data.description }),
                    ...(input.data.categoryId !== undefined && { categoryId: input.data.categoryId }),
                    ...validated,
                    lifecycle: { state: "active" },
                    uploadFingerprint: fingerprint,
                    createdAt: date,
                    updatedAt: date,
                });
                upload = {
                    attemptId: new ObjectId().toHexString(),
                    phase: "held",
                    document,
                    media: prepareRepositoryPrivateMedia(document),
                    expiresAt: new Date(date.getTime() + REPOSITORY_HOLD_MS),
                    checksum,
                };
                if (!(await quota.reserve(upload))) {
                    const concurrent = (await quota.get(circleId))?.uploads.some((entry) =>
                        entry.document._id.equals(id),
                    );
                    if (concurrent) throw unavailableUpload();
                    const committed = await existingDocument(circleId, id, actor, fingerprint);
                    if (committed) return committed;
                    throw new RepositoryError("Repository quota or pending-upload limit reached.");
                }
            }

            verifyAttempt(upload, circleId);
            if (upload.phase !== "held") {
                if (upload.phase === "discarding") {
                    await discard(upload);
                    throw new RepositoryError("The interrupted upload was cleaned up. Remove it and select the file again.");
                }
                return finish(upload);
            }
            try {
                // A concurrent request may have completed just before this hold was inserted.
                const committed = await existingDocument(circleId, id, actor, fingerprint);
                if (committed) {
                    await quota.releaseHold(upload);
                    return committed;
                }
                await catalog.guard(actor, circleId, { action: "upload" });
                await objects.ensureBucket();
            } catch (error) {
                await quota.releaseHold(upload);
                throw error;
            }
            if (!(await quota.transition(upload, "held", "writing", now()))) throw unavailableUpload();
            try {
                await objects.put(upload.media, bytes, checksum);
            } catch {
                // An SDK rejection can follow a successful server-side write. Keep the durable charge.
                throw unavailableUpload();
            }
            if (!(await quota.transition(upload, "writing", "stored"))) throw unavailableUpload();
            return finish({ ...upload, phase: "stored" });
        },
        async usage(viewer: string | undefined, circleId: string) {
            await catalog.guard(viewer, circleId, { action: "storage-usage" });
            const rows = await documents
                .aggregate<{
                    _id: string;
                    bytes: number;
                }>([{ $match: { circleId, "lifecycle.state": { $in: ["active", "recycled", "purging"] } } }, { $group: { _id: "$lifecycle.state", bytes: { $sum: "$size" } } }])
                .toArray();
            const active = rows.find((row) => row._id === "active")?.bytes ?? 0;
            const recycled = rows.filter((row) => row._id !== "active").reduce((sum, row) => sum + row.bytes, 0);
            const ledger = await quota.getUsage(circleId);
            if (
                (ledger &&
                    (!Number.isSafeInteger(ledger.chargedBytes) ||
                        (ledger.allowanceBytes != null &&
                            (!Number.isSafeInteger(ledger.allowanceBytes) || ledger.allowanceBytes < 0)))) ||
                (ledger?.chargedBytes ?? 0) < active + recycled
            ) {
                throw new RepositoryError("Repository storage requires reconciliation.");
            }
            return repositoryStorageUsage(ledger, active, recycled);
        },
        async reconcile(viewer: string | undefined, circleId: string, after?: string) {
            await catalog.guard(viewer, circleId, { action: "reconcile-uploads" });
            if (after !== undefined && !repositoryIdSchema.safeParse(after).success) {
                throw new RepositoryError("Invalid Repository input.");
            }
            return recover(circleId, after);
        },
        async runReconciliationBatch(findCircle: (id: ObjectId) => Promise<{ _id?: unknown } | null>) {
            const date = now();
            const nextAt = new Date(date.getTime() + 10 * 60_000);
            const totals = { circles: 0, expired: 0, recovered: 0, pending: 0, errors: 0 };
            for (let i = 0; i < 3; i++) {
                const ledger = await quota.claimUploadCheck(date, nextAt);
                if (!ledger) break;
                totals.circles += 1;
                try {
                    if ((await findCircle(new ObjectId(ledger._id)))?._id?.toString() !== ledger._id) {
                        totals.pending += ledger.uploads.length;
                        continue;
                    }
                    const result = await recover(ledger._id, ledger.reconciliation?.cursor, true);
                    totals.expired += result.expired;
                    totals.recovered += result.recovered;
                    totals.pending += result.remaining;
                    await quota.saveUploadCursor(ledger._id, nextAt, result.nextCursor);
                } catch {
                    totals.errors += 1;
                }
            }
            return totals;
        },
    };
}
