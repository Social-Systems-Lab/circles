import { ObjectId, type Collection, type Document, type Filter } from "mongodb";
import { z } from "zod";
import {
    REPOSITORY_MEDIA_RESOURCE,
    repositoryCategorySchema,
    repositoryDocumentSchema,
    repositoryIdSchema,
    type RepositoryCategory,
    type RepositoryDocument,
} from "@/models/repository";
import type { PrivateMedia } from "@/models/models";
import { canAccessRepository } from "./repository-access";
import { PRIVATE_MEDIA_PATH_PREFIX, requireRepositoryBucket } from "./private-media";
import { type createRepositoryQuotaStore, isDuplicateRepositoryKey, REPOSITORY_RETENTION_MS, REPOSITORY_STORAGE_RECONCILIATION_REQUIRED } from "./repository-quota";

export class RepositoryError extends Error {
    constructor(message = "Repository unavailable.") {
        super(message);
    }
}

export type RepositoryAuthorization = typeof canAccessRepository;

export const repositoryTitle = z.string().trim().min(1).max(200);
export const repositoryDescription = z.string().trim().max(4000);
const repositoryCategoryName = z.string().trim().min(1).max(100);
const pageFields = {
    offset: z.number().int().min(0).max(10_000).default(0),
    limit: z.number().int().min(1).max(50).default(25),
};
const pages = z.strictObject(pageFields);
const listInput = z.strictObject({
    ...pageFields,
    search: z.string().trim().max(100).optional(),
    categoryId: repositoryIdSchema.nullable().optional(),
    sort: z.enum(["newest", "oldest", "title"]).default("newest"),
});
const metadataInput = z
    .strictObject({
        title: repositoryTitle.optional(),
        description: repositoryDescription.nullable().optional(),
        categoryId: repositoryIdSchema.nullable().optional(),
    })
    .refine((patch) => Object.values(patch).some((value) => value !== undefined));

export function parseRepositoryId(value: unknown): string {
    const id = repositoryIdSchema.safeParse(value);
    if (!id.success) throw new RepositoryError();
    return id.data;
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new RepositoryError("Invalid Repository input.");
    return parsed.data;
}

const activeCategory = (circleId: string, id?: string): Filter<RepositoryCategory> => ({
    circleId,
    deletedAt: null,
    ...(id && { _id: new ObjectId(id) }),
});

function scopeDocument(circleId: string, id: unknown): Filter<RepositoryDocument> {
    return { _id: new ObjectId(parseRepositoryId(id)), circleId };
}

function activeDocument(scope: Filter<RepositoryDocument>): Filter<RepositoryDocument> {
    return { ...scope, "lifecycle.state": "active" };
}

export function createRepositoryCatalog({
    documents,
    categories,
    media,
    quota,
    authorize = canAccessRepository,
    now = () => new Date(),
    bucket = requireRepositoryBucket,
}: {
    documents: Collection<RepositoryDocument>;
    categories: Collection<RepositoryCategory>;
    quota: ReturnType<typeof createRepositoryQuotaStore>;
    media: Collection<PrivateMedia>;
    authorize?: RepositoryAuthorization;
    now?: () => Date;
    bucket?: () => string;
}) {
    async function guard(
        viewer: string | undefined,
        circleId: string,
        operation: Parameters<RepositoryAuthorization>[2],
    ) {
        if (!viewer || !(await authorize(viewer, circleId, operation))) throw new RepositoryError();
        return viewer;
    }

    async function requireCategory(circleId: string, categoryId?: string | null) {
        if (categoryId && !(await categories.findOne(activeCategory(circleId, categoryId)))) {
            throw new RepositoryError("Category unavailable.");
        }
    }

    async function clearDeletedCategory(document: RepositoryDocument) {
        if (!document.categoryId || (await categories.findOne(activeCategory(document.circleId, document.categoryId))))
            return;
        await documents.updateOne(
            { _id: document._id, circleId: document.circleId, categoryId: document.categoryId },
            { $unset: { categoryId: "" } },
        );
    }

    async function target(circleId: string, documentId: unknown) {
        const parsed = repositoryDocumentSchema.safeParse(await documents.findOne(scopeDocument(circleId, documentId)));
        if (!parsed.success) throw new RepositoryError();
        return parsed.data;
    }

    // Join before pagination so an incomplete upload or a cross-circle media reference cannot change the page.
    function linkedMedia(circleId: string): Document[] {
        return [
            { $set: { mediaObjectId: { $convert: { input: "$mediaId", to: "objectId", onError: null } } } },
            {
                $lookup: {
                    from: media.collectionName,
                    localField: "mediaObjectId",
                    foreignField: "_id",
                    as: "linkedMedia",
                },
            },
            { $unwind: "$linkedMedia" },
            {
                $match: {
                    "linkedMedia.storageClass": "private",
                    "linkedMedia.bucket": bucket(),
                    "linkedMedia.ownerType": "circle",
                    "linkedMedia.circleId": circleId,
                    "linkedMedia.resourceType": REPOSITORY_MEDIA_RESOURCE,
                    "linkedMedia.conversationId": { $exists: false },
                    $expr: {
                        $and: [
                            { $eq: ["$mediaId", { $toString: "$linkedMedia._id" }] },
                            { $eq: ["$linkedMedia.resourceId", { $toString: "$_id" }] },
                            { $eq: ["$linkedMedia.size", "$size"] },
                            { $eq: ["$linkedMedia.contentType", "$contentType"] },
                            { $eq: ["$linkedMedia.originalName", "$originalFilename"] },
                            { $eq: ["$linkedMedia.uploadedByDid", "$uploadedByDid"] },
                            {
                                $regexMatch: {
                                    input: {
                                        $convert: {
                                            input: "$linkedMedia.objectKey",
                                            to: "string",
                                            onError: "",
                                            onNull: "",
                                        },
                                    },
                                    regex: {
                                        $concat: [
                                            "^circle/" + circleId + "/repository/",
                                            { $toString: "$_id" },
                                            String.raw`/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\.[a-z0-9]{1,10})?$`,
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            },
            { $unset: ["linkedMedia", "mediaObjectId"] },
        ];
    }

    function linkedCategory(circleId: string): Document[] {
        return [
            { $set: { categoryObjectId: { $convert: { input: "$categoryId", to: "objectId", onError: null } } } },
            {
                $lookup: {
                    from: categories.collectionName,
                    localField: "categoryObjectId",
                    foreignField: "_id",
                    pipeline: [{ $match: activeCategory(circleId) }, { $project: { _id: 1 } }],
                    as: "activeCategory",
                },
            },
        ];
    }

    async function categoryCounts(circleId: string) {
        const rows = await documents.aggregate<{ _id: string | null; count: number }>([
            { $match: activeDocument({ circleId }) },
            ...linkedMedia(circleId),
            ...linkedCategory(circleId),
            { $group: { _id: { $toString: { $arrayElemAt: ["$activeCategory._id", 0] } }, count: { $sum: 1 } } },
        ]).toArray();
        return {
            all: rows.reduce((total, row) => total + row.count, 0),
            uncategorised: rows.find((row) => row._id === null)?.count ?? 0,
            byCategory: Object.fromEntries(rows.flatMap((row) => row._id ? [[row._id, row.count]] : [])),
        };
    }

    async function metadata(circleId: string, rows: RepositoryDocument[]) {
        const ids = rows.flatMap(({ categoryId }) =>
            repositoryIdSchema.safeParse(categoryId).success ? [new ObjectId(categoryId)] : [],
        );
        const present = ids.length
            ? new Set(
                  (
                      await categories
                          .find(
                              { ...activeCategory(circleId), _id: { $in: ids } },
                              {
                                  projection: { _id: 1 },
                              },
                          )
                          .toArray()
                  ).map((category) => category._id.toHexString()),
              )
            : new Set<string>();

        return rows.map((document) => ({
            id: document._id.toHexString(),
            title: document.title,
            originalFilename: document.originalFilename,
            description: document.description,
            categoryId: document.categoryId && present.has(document.categoryId) ? document.categoryId : null,
            contentType: document.contentType,
            size: document.size,
            createdAt: document.createdAt,
            updatedAt: document.updatedAt,
        }));
    }

    async function activeMetadata(circleId: string, rows: RepositoryDocument[]) {
        return (await metadata(circleId, rows)).map((item, index) => ({
            ...item,
            downloadUrl: PRIVATE_MEDIA_PATH_PREFIX + rows[index].mediaId,
        }));
    }

    let indexReady: Promise<string> | undefined;
    function categoryNamesIndex() {
        indexReady ??= categories
            .createIndex(
                { circleId: 1, nameKey: 1 },
                {
                    unique: true,
                    partialFilterExpression: { deletedAt: null },
                },
            )
            .catch((error: unknown) => {
                indexReady = undefined;
                throw error;
            });
        return indexReady;
    }

    async function categoryTarget(circleId: string, id: unknown) {
        const parsed = repositoryCategorySchema.safeParse(
            await categories.findOne({
                _id: new ObjectId(parseRepositoryId(id)),
                circleId,
            }),
        );
        if (!parsed.success) throw new RepositoryError("Category unavailable.");
        return parsed.data;
    }

    return {
        guard,
        requireCategory,
        clearDeletedCategory,
        async list(viewer: string | undefined, circleId: string, options: unknown) {
            await guard(viewer, circleId, { action: "list" });
            const input = parseInput(listInput, options);
            await requireCategory(circleId, input.categoryId);
            const filter = activeDocument({ circleId, ...(input.categoryId && { categoryId: input.categoryId }) });
            if (input.search) {
                const query = input.search.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
                filter.$or = ["title", "originalFilename", "description"].map((field) => ({
                    [field]: { $regex: query, $options: "i" },
                }));
            }
            const sort =
                input.sort === "title"
                    ? { title: 1, _id: 1 }
                    : input.sort === "oldest"
                      ? { createdAt: 1, _id: 1 }
                      : { createdAt: -1, _id: -1 };
            // Treat references to removed or foreign categories the same as an unset category before paginating.
            const uncategorised = input.categoryId === null
                ? [...linkedCategory(circleId), { $match: { "activeCategory.0": { $exists: false } } }]
                : [];
            const rows = await documents
                .aggregate<RepositoryDocument>([
                    { $match: filter },
                    ...uncategorised,
                    { $sort: sort },
                    ...linkedMedia(circleId),
                    { $skip: input.offset },
                    { $limit: input.limit + 1 },
                ])
                .toArray();
            if (input.categoryId) await requireCategory(circleId, input.categoryId);
            return {
                documents: await activeMetadata(circleId, rows.slice(0, input.limit)),
                hasMore: rows.length > input.limit,
            };
        },
        async get(viewer: string | undefined, circleId: string, documentId: unknown) {
            await guard(viewer, circleId, { action: "list" });
            const document = await target(circleId, documentId);
            await guard(viewer, circleId, { action: "read", document });
            const linked = await documents
                .aggregate<RepositoryDocument>([
                    { $match: activeDocument(scopeDocument(circleId, documentId)) },
                    ...linkedMedia(circleId),
                ])
                .next();
            if (!linked) throw new RepositoryError();
            return (await activeMetadata(circleId, [linked]))[0];
        },
        async edit(viewer: string | undefined, circleId: string, documentId: unknown, changes: unknown) {
            await guard(viewer, circleId, { action: "manage-catalog" });
            const input = parseInput(metadataInput, changes);
            const document = await target(circleId, documentId);
            await guard(viewer, circleId, { action: "edit", document });
            await requireCategory(circleId, input.categoryId);

            const $set = {
                updatedAt: now(),
                ...(input.title !== undefined && { title: input.title }),
                ...(input.description != null && { description: input.description }),
                ...(input.categoryId != null && { categoryId: input.categoryId }),
            };
            const $unset = {
                ...(input.description === null && { description: "" as const }),
                ...(input.categoryId === null && { categoryId: "" as const }),
            };
            const result = await documents.updateOne(activeDocument(scopeDocument(circleId, documentId)), {
                $set,
                $unset,
            });
            if (!result.matchedCount) throw new RepositoryError();
            if (input.categoryId) await clearDeletedCategory({ ...document, categoryId: input.categoryId });
        },
        async listCategories(viewer: string | undefined, circleId: string, options: unknown) {
            await guard(viewer, circleId, { action: "list" });
            const { offset, limit } = parseInput(pages, options);
            const [rows, counts] = await Promise.all([
                categories.find(activeCategory(circleId))
                    .sort({ nameKey: 1, _id: 1 })
                    .skip(offset)
                    .limit(limit + 1)
                    .toArray(),
                offset === 0 ? categoryCounts(circleId) : undefined,
            ]);
            return {
                categories: rows.slice(0, limit).map(({ _id, name }) => ({ id: _id.toHexString(), name })),
                hasMore: rows.length > limit,
                counts,
            };
        },
        async createCategory(viewer: string | undefined, circleId: string, value: unknown) {
            await guard(viewer, circleId, { action: "create-category" });
            const name = parseInput(repositoryCategoryName, value);
            await categoryNamesIndex();
            const id = new ObjectId();
            const admission = await quota.beginCategoryCreation(circleId, id);
            if (admission === "reconciliation") throw new RepositoryError(REPOSITORY_STORAGE_RECONCILIATION_REQUIRED);
            if (!admission) {
                throw new RepositoryError("Category creation is busy or Circle deletion is in progress. Retry in a moment.");
            }
            try {
                await guard(viewer, circleId, { action: "create-category" });
            } catch (error) {
                await quota.finishCategoryCreation(circleId, id);
                throw error;
            }
            try {
                const date = now();
                await categories.insertOne({
                    _id: id,
                    circleId,
                    name,
                    nameKey: name.normalize("NFKC").toLowerCase(),
                    createdAt: date,
                    updatedAt: date,
                    deletedAt: null,
                });
            } catch (error) {
                // An unknown write outcome keeps its admission claim until an administrator fences the ID.
                if (!isDuplicateRepositoryKey(error)) throw error;
                await quota.finishCategoryCreation(circleId, id);
                if (await categories.findOne({ _id: id, repositoryCategoryCancelled: true }, { projection: { _id: 1 } })) {
                    throw new RepositoryError("Category creation was cancelled by an administrator.");
                }
                throw new RepositoryError("Category name already exists.");
            }
            await quota.finishCategoryCreation(circleId, id);
            return { id: id.toHexString(), name };
        },
        async renameCategory(viewer: string | undefined, circleId: string, categoryId: unknown, value: unknown) {
            await guard(viewer, circleId, { action: "manage-catalog" });
            const category = await categoryTarget(circleId, categoryId);
            await guard(viewer, circleId, { action: "edit-category", category });
            const name = parseInput(repositoryCategoryName, value);
            await categoryNamesIndex();
            try {
                const result = await categories.updateOne(activeCategory(circleId, category._id.toHexString()), {
                    $set: { name, nameKey: name.normalize("NFKC").toLowerCase(), updatedAt: now() },
                });
                if (!result.matchedCount) throw new RepositoryError("Category unavailable.");
            } catch (error) {
                if (isDuplicateRepositoryKey(error)) throw new RepositoryError("Category name already exists.");
                throw error;
            }
        },
        async deleteCategory(viewer: string | undefined, circleId: string, categoryId: unknown) {
            await guard(viewer, circleId, { action: "manage-catalog" });
            const category = await categoryTarget(circleId, categoryId);
            await guard(viewer, circleId, { action: "delete-category", category });
            const key = category._id.toHexString();
            const date = now();
            // Hide the category first. Repeating deletion safely completes reference cleanup.
            await categories.updateOne(activeCategory(circleId, key), { $set: { deletedAt: date, updatedAt: date } });
            await documents.updateMany(
                { circleId, categoryId: key },
                { $unset: { categoryId: "" }, $max: { updatedAt: date } },
            );
        },
        async recycle(viewer: string | undefined, circleId: string, documentId: unknown) {
            await guard(viewer, circleId, { action: "manage-recycle-bin" });
            const document = await target(circleId, documentId);
            const recycledByDid = await guard(viewer, circleId, { action: "recycle", document });
            const recycledAt = now();
            const recycleId = new ObjectId().toHexString();
            const result = await documents.updateOne(activeDocument(scopeDocument(circleId, documentId)), {
                $set: {
                    lifecycle: {
                        state: "recycled",
                        recycledAt,
                        recycledByDid,
                        recycleId,
                        purgeAfter: new Date(recycledAt.getTime() + REPOSITORY_RETENTION_MS),
                    },
                    updatedAt: recycledAt,
                },
            });
            if (!result.matchedCount) throw new RepositoryError();
            return { recycleId };
        },
        async restore(viewer: string | undefined, circleId: string, documentId: unknown, expectedRecycleId?: unknown) {
            await guard(viewer, circleId, { action: "manage-recycle-bin" });
            const document = await target(circleId, documentId);
            await guard(viewer, circleId, { action: "restore", document });
            if (document.lifecycle.state !== "recycled" ||
                (expectedRecycleId !== undefined && document.lifecycle.recycleId !== parseRepositoryId(expectedRecycleId))) {
                throw new RepositoryError();
            }
            const filter = {
                ...scopeDocument(circleId, documentId),
                "lifecycle.state": "recycled",
                "lifecycle.recycledAt": document.lifecycle.recycledAt,
                "lifecycle.recycleId": document.lifecycle.recycleId ?? { $exists: false },
            };
            const linked = await documents.aggregate([{ $match: filter }, ...linkedMedia(circleId)]).next();
            if (!linked) throw new RepositoryError();
            const date = now();
            const deadline =
                document.lifecycle.purgeAfter ??
                new Date(document.lifecycle.recycledAt.getTime() + REPOSITORY_RETENTION_MS);
            if (deadline <= date) throw new RepositoryError();
            await clearDeletedCategory(document);
            const result = await documents.updateOne(filter, {
                $set: { lifecycle: { state: "active" }, updatedAt: date },
            });
            if (!result.matchedCount) throw new RepositoryError();
        },
        async listRecycled(viewer: string | undefined, circleId: string, options: unknown) {
            await guard(viewer, circleId, { action: "list-recycled" });
            const { offset, limit } = parseInput(pages, options);
            const rows = await documents
                .find({ circleId, "lifecycle.state": { $in: ["recycled", "purging"] } })
                .sort({ "lifecycle.recycledAt": -1, _id: -1 })
                .skip(offset)
                .limit(limit + 1)
                .toArray();
            const page = rows.slice(0, limit);
            const items = await metadata(circleId, page);
            const recycled = page.flatMap(({ lifecycle }, index) =>
                lifecycle.state === "recycled" || lifecycle.state === "purging"
                    ? [
                          {
                              ...items[index],
                              recycledAt: lifecycle.recycledAt,
                              purgeAfter:
                                  lifecycle.purgeAfter ??
                                  new Date(lifecycle.recycledAt.getTime() + REPOSITORY_RETENTION_MS),
                              recycledByDid: lifecycle.recycledByDid,
                              cleanupPending: lifecycle.state === "purging",
                          },
                      ]
                    : [],
            );
            const pendingAccounting = await documents.findOne({
                circleId, "lifecycle.state": "purged", quotaPendingBytes: { $exists: true },
            }, { projection: { _id: 1 } });
            return { documents: recycled, hasMore: rows.length > limit, pendingAccounting: Boolean(pendingAccounting) };
        },
    };
}
