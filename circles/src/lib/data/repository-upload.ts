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
import { createRepositoryPublication } from "./repository-publication";
import { REPOSITORY_MAX_FILE_BYTES, validateRepositoryFile } from "./repository-file-policy";
import { getRepositoryDefaultTitle } from "./repository-file-types";
import { createRepositoryCatalog, RepositoryError, repositoryDescription, repositoryTitle } from "./repository-catalog";
import {
    createRepositoryQuotaStore,
    repositoryStorageUsage,
    REPOSITORY_HOLD_MS,
    REPOSITORY_STORAGE_RECONCILIATION_REQUIRED,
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
    publication,
    objects = repositoryPrivateObjects,
    now = () => new Date(),
}: {
    catalog: ReturnType<typeof createRepositoryCatalog>;
    quota: ReturnType<typeof createRepositoryQuotaStore>;
    documents: Collection<RepositoryDocument>;
    media: Collection<PrivateMedia>;
    publication: ReturnType<typeof createRepositoryPublication>;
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
        // An acknowledged or positively matched PUT is the only kind that can reach cleanup.
        const stage = await publication.getStage(upload);
        if (stage && (!stage.publicationPending.rejected || stage.publicationPending.token)) throw unavailableUpload();
        const rejected = stage ?? await publication.findRejection(upload);
        if (await documents.findOne({
            $or: [{ _id: upload.document._id }, { mediaId: upload.document.mediaId }],
            ...(rejected && { _id: { $ne: rejected._id } }),
        })) throw unavailableUpload();
        if (!(await publication.canDiscardMedia(upload)) ||
            await media.findOne({
                _id: { $ne: upload.media._id }, bucket: upload.media.bucket, objectKey: upload.media.objectKey,
            })) throw unavailableUpload();

        await objects.discard(upload.media, upload.checksum);
        await publication.retireMedia(upload);
        await publication.retireRejectedStage(upload);
        if (!(await quota.releaseDiscarded(upload))) throw unavailableUpload();
    }

    function matchesDocument(upload: RepositoryUpload, existing: RepositoryDocument) {
        const document = upload.document;
        return existing.circleId === document.circleId &&
            existing.uploadedByDid === document.uploadedByDid &&
            existing.mediaId === document.mediaId &&
            existing.uploadFingerprint === document.uploadFingerprint;
    }

    async function publish(upload: RepositoryUpload) {
        const document = upload.document;
        const stage = await publication.getStage(upload);
        if (stage?.publicationPending.rejected) {
            await publication.recoverCircle(document.circleId);
            if (await quota.transition(upload, "publishing", "discarding")) await discard(upload);
            throw new RepositoryError();
        }
        const matchedObject = await objects.matches(upload.media, upload.checksum);
        const current = await documents.findOne({ _id: document._id, "lifecycle.state": { $ne: "staged" } });
        if (current && (!matchesDocument(upload, current) || current.lifecycle.state !== "active")) throw unavailableUpload();
        if (current && await storedMediaMatches(upload)) {
            if (!matchedObject) throw unavailableUpload();
            await quota.complete(upload);
            return { id: document._id.toHexString() };
        }

        const stillPublishing = async () => (await quota.get(document.circleId))?.uploads.some(
            ({ attemptId, phase }) => attemptId === upload.attemptId && phase === "publishing",
        );
        if (!(await stillPublishing())) throw unavailableUpload();
        const lease = await publication.acquire(upload, current ?? undefined);
        if (!lease) throw unavailableUpload();
        let rejected = false;
        try {
            if (!(await stillPublishing())) throw unavailableUpload();

            let authorized = await publication.lockUploader(document.circleId, lease);
            if (authorized) {
                try {
                    await catalog.guard(document.uploadedByDid, document.circleId, { action: "upload" });
                } catch (error) {
                    if (!(error instanceof RepositoryError)) throw error;
                    authorized = false;
                }
            }
            if (!authorized) {
                rejected = await publication.reject(upload, lease);
            } else {
                if (!matchedObject) throw unavailableUpload();
                if (!(await publication.writeMedia(upload, lease))) throw unavailableUpload();
                if (!(await storedMediaMatches(upload))) throw unavailableUpload();
                if (!(await publication.activate(upload, lease))) throw unavailableUpload();
            }
            if (!authorized && !rejected) throw new RepositoryError();
        } finally {
            // This fences the worker before unblocking permission changes, independently of storage and quota.
            await publication.release(document.circleId, lease);
        }

        if (rejected) {
            if (await quota.transition(upload, "publishing", "discarding")) await discard(upload);
            throw new RepositoryError();
        }
        await catalog.clearDeletedCategory(document);
        await quota.complete(upload);
        return { id: document._id.toHexString() };
    }

    async function finish(upload: RepositoryUpload) {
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
        const existing = await documents.findOne<RepositoryDocument & { rejectedAttemptId?: string }>(
            { circleId, _id: id, "lifecycle.state": { $ne: "staged" } },
        );
        if (!existing) return null;
        if (existing.rejectedAttemptId) {
            throw new RepositoryError("This upload was rejected. Select the file again to start a new upload.");
        }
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
                    await publication.recoverCircle(circleId);
                    await discard(upload);
                } else if (upload.phase === "publishing") {
                    const committed = await documents.findOne({
                        _id: upload.document._id,
                        circleId,
                        mediaId: upload.document.mediaId,
                        uploadFingerprint: upload.document.uploadFingerprint,
                        "lifecycle.state": { $ne: "staged" },
                    });
                    if (committed && (await storedMediaMatches(upload, committed))) {
                        if (!(await objects.matches(upload.media, upload.checksum))) continue;
                        await quota.complete(upload);
                    } else {
                        await finish(upload);
                    }
                } else {
                    await finish(upload);
                }
                recovered += 1;
            } catch {
                // A rejected upload may have been discarded even though publication reported denial.
                if (!(await quota.get(circleId))?.uploads.some(({ attemptId }) => attemptId === upload.attemptId)) {
                    recovered += 1;
                }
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
            if (ledger?.circleDeletion) throw new RepositoryError("Circle deletion is in progress. New uploads are unavailable.");
            let upload = ledger?.uploads.find((entry) => entry.document._id.equals(id));

            if (upload) {
                if (upload.document.uploadFingerprint !== fingerprint) {
                    throw new RepositoryError("This upload request ID is already in use.");
                }
            } else {
                await catalog.requireCategory(circleId, input.data.categoryId);
                if (!ledger && !(await quota.initialize(circleId))) {
                    throw new RepositoryError(REPOSITORY_STORAGE_RECONCILIATION_REQUIRED);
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
                    const currentLedger = await quota.get(circleId);
                    if (currentLedger?.circleDeletion) {
                        throw new RepositoryError("Circle deletion is in progress. New uploads are unavailable.");
                    }
                    if (currentLedger?.uploads.some((entry) => entry.document._id.equals(id))) throw unavailableUpload();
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
