import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { Circles, Members, PrivateMediaCollection, RepositoryCategories, RepositoryDocuments, RepositoryQuotas } from "@/lib/data/db";
import { canAccessRepository } from "@/lib/data/repository-access";
import { createRepositoryCatalog } from "@/lib/data/repository-catalog";
import { createRepositoryQuotaStore } from "@/lib/data/repository-quota";
import { createRepositoryPublication } from "@/lib/data/repository-publication";
import { createRepositoryUploads } from "@/lib/data/repository-upload";
import { createRepositoryUploadHandler } from "./handler";

export const runtime = "nodejs";

const documents = RepositoryDocuments;
const media = PrivateMediaCollection;
const quota = createRepositoryQuotaStore(RepositoryQuotas, RepositoryDocuments, PrivateMediaCollection);
const catalog = createRepositoryCatalog({ documents, media, categories: RepositoryCategories, quota });
const uploads = createRepositoryUploads({ catalog, quota, documents, media, publication: createRepositoryPublication(Circles, Members, RepositoryDocuments, PrivateMediaCollection) });

export const POST = createRepositoryUploadHandler({
    authenticate: getAuthenticatedUserDid,
    authorize: canAccessRepository,
    upload: uploads.upload,
});
