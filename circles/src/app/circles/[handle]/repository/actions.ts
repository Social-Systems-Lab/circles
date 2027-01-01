"use server";

import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { Members, Circles, PrivateMediaCollection, RepositoryCategories, RepositoryDocuments, RepositoryQuotas } from "@/lib/data/db";
import { createRepositoryCatalog, RepositoryError, parseRepositoryId } from "@/lib/data/repository-catalog";
import { createRepositoryQuotaStore } from "@/lib/data/repository-quota";
import { createRepositoryPurge } from "@/lib/data/repository-purge";
import { createRepositoryPublication } from "@/lib/data/repository-publication";
import { createRepositoryUploads } from "@/lib/data/repository-upload";

const quota = createRepositoryQuotaStore(RepositoryQuotas, RepositoryDocuments, PrivateMediaCollection);
const catalog = createRepositoryCatalog({
    documents: RepositoryDocuments,
    categories: RepositoryCategories,
    media: PrivateMediaCollection,
    quota,
});

const purge = createRepositoryPurge({
    catalog,
    quota,
    documents: RepositoryDocuments,
    media: PrivateMediaCollection,
    findCircle: (_id) => Circles.findOne({ _id }, { projection: { _id: 1 } }),
});
const uploads = createRepositoryUploads({
    publication: createRepositoryPublication(Circles, Members, RepositoryDocuments, PrivateMediaCollection),
    catalog,
    quota,
    documents: RepositoryDocuments,
    media: PrivateMediaCollection,
});

async function run<T>(circle: unknown, action: (did: string, circleId: string) => Promise<T>) {
    try {
        const did = await getAuthenticatedUserDid();
        if (!did) throw new RepositoryError();
        const result = await action(did, parseRepositoryId(circle));
        return { ok: true as const, result };
    } catch (error) {
        // Driver errors can contain document identifiers, object keys, or query data.
        return {
            ok: false as const,
            message: error instanceof RepositoryError ? error.message : "Repository unavailable.",
        };
    }
}

export async function getRepositoryStorageUsage(circleId: string) {
    return run(circleId, (did, id) => uploads.usage(did, id));
}

export async function reconcileRepositoryUploads(circleId: string, after?: string) {
    return run(circleId, (did, id) => uploads.reconcile(did, id, after));
}

export async function listRepositoryDocuments(circleId: string, options: unknown = {}) {
    return run(circleId, (did, id) => catalog.list(did, id, options));
}

export async function getRepositoryDocument(circleId: string, documentId: string) {
    return run(circleId, (did, id) => catalog.get(did, id, documentId));
}

export async function editRepositoryDocument(circleId: string, documentId: string, changes: unknown) {
    return run(circleId, (did, id) => catalog.edit(did, id, documentId, changes));
}

export async function listRepositoryCategories(circleId: string, options: unknown = {}) {
    return run(circleId, (did, id) => catalog.listCategories(did, id, options));
}

export async function createRepositoryCategory(circleId: string, name: string) {
    return run(circleId, (did, id) => catalog.createCategory(did, id, name));
}

export async function renameRepositoryCategory(circleId: string, categoryId: string, name: string) {
    return run(circleId, (did, id) => catalog.renameCategory(did, id, categoryId, name));
}

export async function deleteRepositoryCategory(circleId: string, categoryId: string) {
    return run(circleId, (did, id) => catalog.deleteCategory(did, id, categoryId));
}

export async function recycleRepositoryDocument(circleId: string, documentId: string) {
    return run(circleId, (did, id) => catalog.recycle(did, id, documentId));
}

export async function restoreRepositoryDocument(circleId: string, documentId: string, recycleId?: string) {
    return run(circleId, (did, id) => catalog.restore(did, id, documentId, recycleId));
}

export async function permanentlyDeleteRepositoryDocument(circleId: string, documentId: string) {
    return run(circleId, (did, id) => purge.permanentlyDelete(did, id, documentId));
}

export async function listRecycledRepositoryDocuments(circleId: string, options: unknown = {}) {
    return run(circleId, (did, id) => catalog.listRecycled(did, id, options));
}
