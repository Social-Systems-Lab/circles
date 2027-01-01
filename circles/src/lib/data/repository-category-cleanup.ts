import { ObjectId, type Collection } from "mongodb";
import type { RepositoryCategory, RepositoryDocument } from "@/models/repository";
import type { createRepositoryQuotaStore } from "./repository-quota";

const CLEANUP_BATCH_SIZE = 100;

export async function clearRepositoryCategoriesForDeletion(
    circleId: string,
    {
        categories,
        documents,
        quota,
        now = () => new Date(),
    }: {
        categories: Collection<RepositoryCategory>;
        documents: Collection<RepositoryDocument>;
        quota: ReturnType<typeof createRepositoryQuotaStore>;
        now?: () => Date;
    },
) {
    const id = new ObjectId(circleId).toHexString();
    const date = now();

    for (const categoryId of (await quota.get(id))?.categoryCreations ?? []) {
        // An interrupted insert may still arrive. Occupy its ID before releasing the quota claim.
        // The marker has no name, so it cannot be used as a category.
        await categories.replaceOne(
            {
                _id: categoryId,
                $or: [{ circleId: id }, { repositoryCategoryCancelled: true, circleId: { $exists: false } }],
            },
            { deletedAt: date, repositoryCategoryCancelled: true } as unknown as RepositoryCategory,
            { upsert: true },
        );
        // Keep the claim until reference cleanup finishes so retries still know which ID to unlink.
        await documents.updateMany(
            { circleId: id, categoryId: categoryId.toHexString() },
            { $unset: { categoryId: "" } },
        );
        await quota.finishCategoryCreation(id, categoryId);
    }

    const rows = await categories
        .find({ circleId: id }, { projection: { _id: 1 } })
        .limit(CLEANUP_BATCH_SIZE)
        .toArray();
    if (rows.length) {
        const ids = rows.map(({ _id }) => _id);
        const scope = { circleId: id, _id: { $in: ids } };
        // A bounded snapshot prevents this cleanup from deleting categories created later.
        await categories.updateMany({ ...scope, deletedAt: null }, { $set: { deletedAt: date } });
        await documents.updateMany(
            { circleId: id, categoryId: { $in: ids.map((categoryId) => categoryId.toHexString()) } },
            { $unset: { categoryId: "" } },
        );
        await categories.deleteMany(scope);
    }

    return (
        !!(await categories.findOne({ circleId: id }, { projection: { _id: 1 } })) ||
        Boolean((await quota.get(id))?.categoryCreations?.length)
    );
}
