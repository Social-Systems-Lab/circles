import type {
    createRepositoryCategory,
    getRepositoryStorageUsage,
    listRecycledRepositoryDocuments,
    listRepositoryCategories,
    listRepositoryDocuments,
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
export type UploadResult = { ok: true; result: { id: string } } | { ok: false; message: string };
export type RepositoryPermissions = NonNullable<Awaited<ReturnType<typeof getRepositoryAccess>>>;
export type LibraryDocument = Successful<DocumentResult>["documents"][number];
export type LibraryCategoryCounts = NonNullable<Successful<CategoryResult>["counts"]>;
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
            errors.push(file.name + " exceeds " + formatRepositorySize(REPOSITORY_MAX_FILE_BYTES) + ".");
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

export async function postRepositoryUpload(circleId: string, data: FormData): Promise<UploadResult> {
    const response = await fetch(`/api/repository/${encodeURIComponent(circleId)}/upload`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
        body: data,
    });
    // Proxies can return HTML on failure. Never show those response bodies to the user.
    if (response.status === 401) return { ok: false, message: "Your session expired. Sign in again, then retry." };
    if (response.status === 403 || response.status === 404) {
        return { ok: false, message: "You don’t have permission to upload here. Check your access." };
    }
    if (response.status === 429) return { ok: false, message: "Another upload is in progress. Retry shortly." };
    if (response.status === 408) return { ok: false, message: "Upload timed out. Check your connection and retry." };
    if (response.status >= 500) return { ok: false, message: "Uploads are temporarily unavailable. Retry later." };
    const payload = await response.json();
    if (response.ok && payload?.ok === true && typeof payload.result?.id === "string") {
        return { ok: true, result: { id: payload.result.id } };
    }
    if (payload?.ok === false && typeof payload.message === "string") return { ok: false, message: payload.message };
    throw new Error("Invalid Repository upload response.");
}

function uploadError(message: string): string {
    if (message === "Repository unavailable.") return "Uploads are temporarily unavailable. Retry later.";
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
    if (bytes < 1_000) return bytes + " B";
    if (bytes < 1_000_000) return (bytes / 1_000).toFixed(1) + " KB";
    return (bytes / 1_000_000).toFixed(1) + " MB";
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
