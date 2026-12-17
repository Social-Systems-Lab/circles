import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { PrivateMediaCollection, RepositoryCategories, RepositoryDocuments, RepositoryQuotas } from "@/lib/data/db";
import { canAccessRepository } from "@/lib/data/repository-access";
import { createRepositoryCatalog } from "@/lib/data/repository-catalog";
import { createRepositoryQuotaStore } from "@/lib/data/repository-quota";
import { createRepositoryUploads } from "@/lib/data/repository-upload";
import { createRepositoryUploadHandler } from "./handler";

export const runtime = "nodejs";

const documents = RepositoryDocuments;
const media = PrivateMediaCollection;
const catalog = createRepositoryCatalog({ documents, media, categories: RepositoryCategories });
const quota = createRepositoryQuotaStore(RepositoryQuotas);
const uploads = createRepositoryUploads({ catalog, quota, documents, media });

export const POST = createRepositoryUploadHandler({
    authenticate: getAuthenticatedUserDid,
    authorize: canAccessRepository,
    upload: uploads.upload,
});
