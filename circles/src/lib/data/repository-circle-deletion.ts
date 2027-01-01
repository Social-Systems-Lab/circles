import { ObjectId, type Collection } from "mongodb";
import type { PrivateMedia } from "@/models/models";
import type { RepositoryCategory, RepositoryDocument } from "@/models/repository";
import {
    type createRepositoryQuotaStore,
    repositoryMediaScope,
    REPOSITORY_STORAGE_RECONCILIATION_REQUIRED,
} from "./repository-quota";

const obligationsMessage =
    "Circle deletion is blocked by Repository documents, categories or storage obligations. Empty the Repository and recycle bin, reconcile pending storage and clear categories before deleting the Circle.";

// Check persisted obligations regardless of module enablement or Repository feature flags.
export async function beginRepositoryCircleDeletion(
    id: string,
    {
        documents,
        categories,
        media,
        quota,
        now = () => new Date(),
    }: {
        documents: Collection<RepositoryDocument>;
        categories: Collection<RepositoryCategory>;
        media: Collection<PrivateMedia>;
        quota: ReturnType<typeof createRepositoryQuotaStore>;
        now?: () => Date;
    },
) {
    const circleId = new ObjectId(id).toHexString();
    async function assertNoArtifacts() {
        if (
            (await categories.findOne({ circleId }, { projection: { _id: 1 } })) ||
            (await documents.findOne(
                {
                    circleId,
                    $or: [
                        { "lifecycle.state": { $nin: ["purged", "rejected"] } },
                        { quotaPendingBytes: { $exists: true } },
                        { mediaId: { $exists: true } },
                        { "lifecycle.object": { $exists: true } },
                    ],
                },
                { projection: { _id: 1 } },
            )) ||
            (await media.findOne(repositoryMediaScope(circleId), { projection: { _id: 1 } }))
        ) {
            throw new Error(obligationsMessage);
        }
    }

    await assertNoArtifacts();
    const claim = await quota.claimCircleDeletion(circleId, now());
    if (claim === "obligations") throw new Error(obligationsMessage);
    if (claim === "reconciliation") throw new Error(REPOSITORY_STORAGE_RECONCILIATION_REQUIRED);
    if (claim === "category-creation") {
        throw new Error(
            "Repository category creation is in progress. Clear Repository categories to cancel it before deleting the Circle.",
        );
    }
    if (claim === "worker-cap") {
        throw new Error(
            "Circle deletion worker tracking is full. Uploads remain closed. Follow the Repository recovery runbook.",
        );
    }
    if (typeof claim === "string") {
        throw new Error("Circle deletion or Repository storage activity is in progress. Retry in a moment.");
    }

    const abandon = () => quota.abandonCircleDeletion(circleId, claim.token);
    try {
        await assertNoArtifacts();
    } catch (error) {
        await abandon();
        throw error;
    }

    // Leave the empty admission record in place after the Circle row is deleted. An upload
    // that passed authorization earlier cannot initialize a fresh ledger and reserve on it.
    return {
        enter: () => quota.enterCircleDeletion(circleId, claim.token),
        abandon,
    };
}
