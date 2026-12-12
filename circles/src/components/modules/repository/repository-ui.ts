import type {
    createRepositoryCategory,
    getRepositoryStorageUsage,
    listRecycledRepositoryDocuments,
    listRepositoryCategories,
    listRepositoryDocuments,
    uploadRepositoryFile,
} from "@/app/circles/[handle]/repository/actions";
import type { getRepositoryAccess } from "@/lib/data/repository-access";
import {
    getRepositoryDefaultTitle,
    getRepositoryFilenameType,
    REPOSITORY_MAX_BATCH_FILES,
    REPOSITORY_MAX_FILE_BYTES,
} from "@/lib/data/repository-file-types";

type Successful<T> = T extends { ok: true; result: infer Result } ? Result : never;

export type DocumentResult = Awaited<ReturnType<typeof listRepositoryDocuments>>;
export type CategoryResult = Awaited<ReturnType<typeof listRepositoryCategories>>;
export type UsageResult = Awaited<ReturnType<typeof getRepositoryStorageUsage>>;
export type RecycleResult = Awaited<ReturnType<typeof listRecycledRepositoryDocuments>>;
export type CategoryMutation = Awaited<ReturnType<typeof createRepositoryCategory>>;
export type UploadResult = Awaited<ReturnType<typeof uploadRepositoryFile>>;
export type RepositoryPermissions = NonNullable<Awaited<ReturnType<typeof getRepositoryAccess>>>;
export type LibraryDocument = Successful<DocumentResult>["documents"][number];
export type LibraryCategory = Successful<CategoryResult>["categories"][number];
export type LibraryUsage = Successful<UsageResult>;
export type RepositorySort = "newest" | "oldest" | "title";

export type UploadItem = {
    file: File;
    requestId: string;
    title: string;
    description: string;
    categoryId: string;
    status: "pending" | "uploading" | "successful" | "failed";
    error?: string;
};

export function addUploadFiles(queue: UploadItem[], files: File[], newId = () => crypto.randomUUID()) {
    const next = [...queue];
    const errors: string[] = [];
    for (const file of files) {
        if (next.length >= REPOSITORY_MAX_BATCH_FILES) {
            errors.push("Add up to five files at a time.");
            break;
        }
        if (file.size > REPOSITORY_MAX_FILE_BYTES) {
            errors.push(file.name + " exceeds 25 MiB.");
            continue;
        }
        if (!file.size || !getRepositoryFilenameType(file.name)) {
            errors.push(file.name + " is empty or uses an unsupported file type.");
            continue;
        }
        next.push({
            file,
            requestId: newId(),
            title: getRepositoryDefaultTitle(file.name),
            description: "",
            categoryId: "",
            status: "pending",
        });
    }
    return { next, errors };
}

function uploadError(message: string): string {
    if (message === "Repository unavailable.") return "Upload unavailable. Your access may have changed.";
    if (message.includes("quota")) return "Not enough storage or too many uploads are pending.";
    return message;
}

export async function submitUploadBatch(
    items: UploadItem[],
    submit: (data: FormData) => Promise<UploadResult>,
    update: (requestId: string, patch: Partial<UploadItem>) => void,
) {
    let successes = 0;
    for (const item of items.slice(0, REPOSITORY_MAX_BATCH_FILES)) {
        if (item.status !== "pending" && item.status !== "failed") continue;
        const data = new FormData();
        data.set("requestId", item.requestId);
        data.set("file", item.file);
        data.set("title", item.title.trim());
        if (item.description.trim()) data.set("description", item.description.trim());
        if (item.categoryId) data.set("categoryId", item.categoryId);
        update(item.requestId, { status: "uploading", error: undefined });
        try {
            const result = await submit(data);
            if (result.ok) {
                successes += 1;
                update(item.requestId, { status: "successful" });
            } else {
                update(item.requestId, { status: "failed", error: uploadError(result.message) });
            }
        } catch {
            update(item.requestId, { status: "failed", error: "Upload failed. Retry this file to continue." });
        }
    }
    return successes;
}

export const privateRepositoryUrl = (url: string) => (/^\/private-media\/[0-9a-f]{24}$/.test(url) ? url : undefined);

const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
export const repositoryPreviewUrl = (document: Pick<LibraryDocument, "contentType" | "downloadUrl">) =>
    imageTypes.has(document.contentType) ? privateRepositoryUrl(document.downloadUrl) : undefined;

export function formatRepositorySize(bytes: number): string {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
    return (bytes / 1024 ** 2).toFixed(1) + " MiB";
}

export function repositoryStorageState(usage: LibraryUsage) {
    const used = usage.activeBytes + usage.recycledBytes + usage.reservedBytes;
    const scale = Math.max(used, usage.allowanceBytes, 1);
    return {
        used,
        portions: [usage.activeBytes, usage.recycledBytes, usage.reservedBytes].map((bytes) => (100 * bytes) / scale),
        warning:
            usage.availableBytes <= 0
                ? "Storage is full."
                : used >= 0.9 * usage.allowanceBytes
                  ? "Storage is nearly full."
                  : undefined,
    };
}
