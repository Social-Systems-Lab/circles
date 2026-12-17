import type { ObjectId } from "mongodb";
import { Circles, PrivateMediaCollection, RepositoryCategories, RepositoryDocuments, RepositoryQuotas } from "./db";
import { createRepositoryCatalog } from "./repository-catalog";
import { createRepositoryPurge } from "./repository-purge";
import { createRepositoryQuotaStore } from "./repository-quota";
import { createRepositoryUploads } from "./repository-upload";

export async function runRepositoryMaintenance() {
    const documents = RepositoryDocuments;
    const media = PrivateMediaCollection;
    const quota = createRepositoryQuotaStore(RepositoryQuotas);
    const catalog = createRepositoryCatalog({ documents, media, categories: RepositoryCategories });
    const findCircle = (_id: ObjectId) => Circles.findOne({ _id }, { projection: { _id: 1 } });
    const uploads = createRepositoryUploads({ catalog, quota, documents, media });
    const purge = createRepositoryPurge({ catalog, quota, documents, media, findCircle });

    // Complete eligible uploads before purging documents that may still have a publication reservation.
    const reconciliation = await uploads.runReconciliationBatch(findCircle);
    return { reconciliation, purge: await purge.runBatch() };
}
