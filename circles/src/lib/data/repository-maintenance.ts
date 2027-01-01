import type { ObjectId } from "mongodb";
import { Members, Circles, PrivateMediaCollection, RepositoryCategories, RepositoryDocuments, RepositoryQuotas } from "./db";
import { createRepositoryCatalog } from "./repository-catalog";
import { createRepositoryPurge } from "./repository-purge";
import { createRepositoryQuotaStore } from "./repository-quota";
import { createRepositoryPublication } from "./repository-publication";
import { createRepositoryUploads } from "./repository-upload";

export async function runRepositoryMaintenance() {
    const documents = RepositoryDocuments;
    const media = PrivateMediaCollection;
    const quota = createRepositoryQuotaStore(RepositoryQuotas, RepositoryDocuments, PrivateMediaCollection);
    const catalog = createRepositoryCatalog({ documents, media, categories: RepositoryCategories, quota });
    const findCircle = (_id: ObjectId) => Circles.findOne({ _id }, { projection: { _id: 1 } });
    const publication = createRepositoryPublication(Circles, Members, RepositoryDocuments, PrivateMediaCollection);
    const uploads = createRepositoryUploads({ catalog, quota, documents, media, publication });
    const purge = createRepositoryPurge({ catalog, quota, documents, media, findCircle });

    await publication.recoverExpired();
    // Complete eligible uploads before purging documents that may still have a publication reservation.
    const reconciliation = await uploads.runReconciliationBatch(findCircle);
    return { reconciliation, purge: await purge.runBatch() };
}
