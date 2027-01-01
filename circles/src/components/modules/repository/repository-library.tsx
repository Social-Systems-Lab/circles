"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
    Download,
    FileImage,
    FileSpreadsheet,
    FileText,
    FileType,
    Folder,
    FolderOpen,
    MoreHorizontal,
    Presentation,
    Search,
    Trash2,
    Upload,
    X,
} from "lucide-react";
import {
    createRepositoryCategory,
    deleteRepositoryCategory,
    editRepositoryDocument,
    getRepositoryStorageUsage,
    listRecycledRepositoryDocuments,
    listRepositoryCategories,
    listRepositoryDocuments,
    permanentlyDeleteRepositoryDocument,
    reconcileRepositoryUploads,
    recycleRepositoryDocument,
    renameRepositoryCategory,
    restoreRepositoryDocument,
} from "@/app/circles/[handle]/repository/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/components/ui/use-toast";
import { repositoryOfficeTypes } from "@/lib/data/repository-file-types";
import {
    RepositoryCategoryDialog,
    RepositoryEditDialog,
    RepositoryRecycleDialog,
    RepositoryStorage,
    repositorySelectClass,
} from "./repository-management";
import { RepositoryUploadDialog } from "./repository-upload-dialog";
import {
    formatRepositorySize,
    postRepositoryUpload,
    privateRepositoryUrl,
    repositoryPreviewUrl,
    type CategoryResult,
    type DocumentResult,
    type LibraryCategory,
    type LibraryCategoryCounts,
    type LibraryDocument,
    type RecycleResult,
    type RepositoryPermissions,
    type RepositorySort,
    type UsageResult,
} from "./repository-ui";

const PAGE_SIZE = 25;
const LAST_OFFSET = 10_000;
const SEARCH_DELAY = 250;
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type Query = { search: string; category: string; sort: RepositorySort; offset: number };
type Props = {
    circleId: string;
    permissions: RepositoryPermissions;
    initialDocuments: DocumentResult;
    initialCategories: CategoryResult;
    initialUsage?: UsageResult;
};

function ResultsError({ message, retry }: { message: string; retry: () => void }) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm" role="alert">
            <p>{message}</p>
            <Button variant="outline" size="sm" onClick={retry}>
                Try again
            </Button>
        </div>
    );
}

function ResultsLoading({ label }: { label: string }) {
    return (
        <div role="status" className="space-y-2">
            <span className="sr-only">{label}</span>
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
        </div>
    );
}

function PageNavigation({
    label,
    offset,
    hasMore,
    change,
}: {
    label: string;
    offset: number;
    hasMore: boolean;
    change: (offset: number) => void;
}) {
    if (!offset && !hasMore) return null;
    return (
        <nav aria-label={label} className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm text-muted-foreground">Page {Math.floor(offset / PAGE_SIZE) + 1}</span>
            <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={!offset} onClick={() => change(offset - PAGE_SIZE)}>
                    Previous
                </Button>
                <Button
                    size="sm"
                    variant="outline"
                    disabled={!hasMore || offset >= LAST_OFFSET}
                    onClick={() => change(offset + PAGE_SIZE)}
                >
                    Next
                </Button>
            </div>
        </nav>
    );
}

const documentIcons: Partial<Record<LibraryDocument["contentType"], typeof FileText>> = {
    "text/csv": FileSpreadsheet,
    [repositoryOfficeTypes.docx]: FileType,
    [repositoryOfficeTypes.xlsx]: FileSpreadsheet,
    [repositoryOfficeTypes.pptx]: Presentation,
};

function FileTile({ document, preview }: { document: LibraryDocument; preview: () => void }) {
    const source = repositoryPreviewUrl(document);
    const [brokenSource, setBrokenSource] = useState<string>();
    const Icon = source ? FileImage : (documentIcons[document.contentType] ?? FileText);
    if (source && brokenSource !== source) {
        return (
            <button
                type="button"
                onClick={preview}
                aria-label={"Preview " + document.title}
                className="h-11 w-11 shrink-0 overflow-hidden rounded-md border bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
                {/* Private media must be requested by the browser with its session cookie. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                    src={source}
                    alt=""
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover"
                    onError={() => setBrokenSource(source)}
                />
            </button>
        );
    }
    return (
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md border bg-muted/40 text-muted-foreground">
            <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
    );
}

function PreviewDialog({ document, close }: { document: LibraryDocument; close: () => void }) {
    const src = repositoryPreviewUrl(document);
    const [unavailable, setUnavailable] = useState(false);
    if (!src) return null;
    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) close();
            }}
        >
            <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-3xl overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="break-words">{document.title}</DialogTitle>
                    <DialogDescription>{document.originalFilename}</DialogDescription>
                </DialogHeader>
                {unavailable ? (
                    <p role="alert">Preview unavailable.</p>
                ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                        src={src}
                        alt={document.title}
                        referrerPolicy="no-referrer"
                        className="mx-auto max-h-[65dvh] max-w-full rounded-md object-contain"
                        onError={() => setUnavailable(true)}
                    />
                )}
                <Button asChild variant="outline" className="justify-self-end">
                    <a href={src} download={document.originalFilename}>
                        <Download className="mr-2 h-4 w-4" aria-hidden="true" />
                        Download
                    </a>
                </Button>
            </DialogContent>
        </Dialog>
    );
}

function RepositoryFolders({
    categories,
    counts,
    selected,
    canReview,
    select,
}: {
    categories: LibraryCategory[];
    counts: LibraryCategoryCounts | undefined;
    selected: string;
    canReview: boolean;
    select: (id: string) => void;
}) {
    const folders = [
        { id: "all", name: "All files", count: counts?.all },
        ...categories.map((category) => ({
            ...category,
            count: counts && (counts.byCategory[category.id] ?? 0),
        })),
        { id: "uncategorised", name: "Uncategorised", count: counts?.uncategorised },
        ...(canReview ? [{ id: "bin", name: "Recycle bin", count: undefined }] : []),
    ];
    return (
        <nav aria-label="Repository folders" className="min-w-0">
            <div className="space-y-1 md:hidden">
                <Label htmlFor="repository-folder">Folder</Label>
                <select id="repository-folder" className={repositorySelectClass}
                    value={selected} onChange={(event) => select(event.target.value)}>
                    {folders.map(({ id, name, count }) => (
                        <option key={id} value={id}>{name}{count === undefined ? "" : " (" + count + ")"}</option>
                    ))}
                </select>
            </div>
            <ul className="hidden max-h-[60vh] space-y-1 overflow-y-auto rounded-lg border bg-card p-2 md:block">
                {folders.map(({ id, name, count }) => {
                    const Icon = id === "bin" ? Trash2 : id === selected ? FolderOpen : Folder;
                    return (
                        <li key={id} className={id === "bin" ? "border-t pt-1" : undefined}>
                            <Button type="button" size="sm" variant={id === selected ? "secondary" : "ghost"}
                                aria-current={id === selected ? "true" : undefined}
                                className="h-auto min-h-9 w-full justify-start gap-2 whitespace-normal px-2 py-1.5 text-left"
                                onClick={() => select(id)}>
                                <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <span className="min-w-0 flex-1 break-words">{name}</span>
                                {count !== undefined && (
                                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{count}</span>
                                )}
                            </Button>
                        </li>
                    );
                })}
            </ul>
        </nav>
    );
}

export function RepositoryLibrary({ circleId, permissions, initialDocuments, initialCategories, initialUsage }: Props) {
    const { toast } = useToast();
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState<Query>({ search: "", category: "all", sort: "newest", offset: 0 });
    const currentQuery = useRef(query);
    const [documents, setDocuments] = useState<DocumentResult>(initialDocuments);
    const [loading, setLoading] = useState(false);
    const documentRequest = useRef(0);
    const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [categories, setCategories] = useState<LibraryCategory[]>(
        initialCategories.ok ? initialCategories.result.categories : [],
    );
    const [counts, setCounts] = useState(initialCategories.ok ? initialCategories.result.counts : undefined);
    const [categoryError, setCategoryError] = useState(initialCategories.ok ? "" : initialCategories.message);
    const categoryRequest = useRef(0);
    const [usage, setUsage] = useState(initialUsage);
    const usageRequest = useRef(0);
    const [showBin, setShowBin] = useState(false);
    const [binOffset, setBinOffset] = useState(0);
    const [recycled, setRecycled] = useState<RecycleResult>();
    const [binLoading, setBinLoading] = useState(false);
    const binRequest = useRef(0);
    const [restoring, setRestoring] = useState<string>();
    const restoreInProgress = useRef(false);
    const currentBinOffset = useRef(0);
    const [deleting, setDeleting] = useState<{ id: string; title: string }>();
    const [recovering, setRecovering] = useState(false);
    const recoveryCursor = useRef<string | undefined>(undefined);
    const [uploadOpen, setUploadOpen] = useState(false);
    const [droppedFiles, setDroppedFiles] = useState<File[]>();
    const [dragging, setDragging] = useState(false);
    const uploadTrigger = useRef<HTMLButtonElement>(null);
    const [categoriesOpen, setCategoriesOpen] = useState(false);
    const [selected, setSelected] = useState<{ action: "edit" | "recycle" | "preview"; document: LibraryDocument }>();

    function loadDocuments(next: Query, stepBackOnEmpty = false, delay = 0) {
        clearTimeout(searchTimer.current);
        const request = ++documentRequest.current;
        currentQuery.current = next;
        setQuery(next);
        setLoading(true);

        async function fetchDocuments() {
            try {
                const categoryId =
                    next.category === "all" ? undefined : next.category === "uncategorised" ? null : next.category;
                const result = await listRepositoryDocuments(circleId, {
                    search: next.search,
                    categoryId,
                    sort: next.sort,
                    offset: next.offset,
                });
                if (request !== documentRequest.current) return;
                if (stepBackOnEmpty && next.offset && result.ok && !result.result.documents.length) {
                    loadDocuments({ ...next, offset: next.offset - PAGE_SIZE }, true);
                    return;
                }
                setDocuments(result);
            } catch {
                if (request === documentRequest.current)
                    setDocuments({ ok: false, message: "Could not load the documents." });
            } finally {
                if (request === documentRequest.current) setLoading(false);
            }
        }

        if (delay) searchTimer.current = setTimeout(() => void fetchDocuments(), delay);
        else void fetchDocuments();
    }

    useEffect(() => () => {
        clearTimeout(searchTimer.current);
        documentRequest.current += 1;
    }, []);

    const loadCategories = useCallback(async () => {
        const request = ++categoryRequest.current;
        const all: LibraryCategory[] = [];
        let nextCounts: LibraryCategoryCounts | undefined;
        try {
            for (let offset = 0; offset <= LAST_OFFSET; offset += 50) {
                const result = await listRepositoryCategories(circleId, { offset, limit: 50 });
                if (request !== categoryRequest.current) return;
                if (!result.ok) {
                    setCategoryError(result.message);
                    return;
                }
                if (offset === 0) nextCounts = result.result.counts;
                all.push(...result.result.categories);
                if (!result.result.hasMore) break;
            }
            setCategories(all);
            setCounts(nextCounts);
            setCategoryError("");
        } catch {
            if (request === categoryRequest.current) setCategoryError("Could not load the categories.");
        }
    }, [circleId]);

    const hasMoreCategories = initialCategories.ok && initialCategories.result.hasMore;
    useEffect(() => {
        if (hasMoreCategories) void loadCategories();
    }, [hasMoreCategories, loadCategories]);

    async function loadUsage() {
        if (!permissions.canReview) return;
        const request = ++usageRequest.current;
        try {
            const result = await getRepositoryStorageUsage(circleId);
            if (request === usageRequest.current) setUsage(result);
        } catch {
            if (request === usageRequest.current) setUsage({ ok: false, message: "Could not load storage usage." });
        }
    }

    async function loadBin(offset: number, stepBackOnEmpty = false) {
        const request = ++binRequest.current;
        setBinOffset(offset);
        currentBinOffset.current = offset;
        setBinLoading(true);
        try {
            const result = await listRecycledRepositoryDocuments(circleId, { offset });
            if (request === binRequest.current) {
                if (stepBackOnEmpty && offset && result.ok && !result.result.documents.length) {
                    void loadBin(offset - PAGE_SIZE, true);
                    return;
                }
                setRecycled(result);
            }
        } catch {
            if (request === binRequest.current) setRecycled({ ok: false, message: "Could not load the recycle bin." });
        } finally {
            if (request === binRequest.current) setBinLoading(false);
        }
    }

    function refreshDocuments() {
        loadDocuments(currentQuery.current, true);
        void loadCategories();
    }

    async function createCategory(name: string) {
        const result = await createRepositoryCategory(circleId, name);
        if (result.ok) {
            categoryRequest.current += 1;
            setCategories((current) => [...current, result.result].sort((a, b) => a.name.localeCompare(b.name)));
            void loadCategories();
            toast({ title: "Category created" });
        }
        return result;
    }

    async function restore(id: string, recycleId?: string) {
        if (!permissions.canRecycle || restoreInProgress.current) return;
        restoreInProgress.current = true;
        setRestoring(id);
        try {
            const result = await restoreRepositoryDocument(circleId, id, recycleId);
            if (!result.ok) {
                toast({ title: "Could not restore", description: result.message, variant: "destructive" });
                return;
            }
            toast({ title: "Document restored" });
            void loadBin(currentBinOffset.current, true);
            refreshDocuments();
            void loadUsage();
        } catch {
            toast({ title: "Could not restore the document", variant: "destructive" });
        } finally {
            restoreInProgress.current = false;
            setRestoring(undefined);
        }
    }

    async function checkPendingUploads() {
        if (!permissions.canRecycle || recovering) return;
        setRecovering(true);
        try {
            const result = await reconcileRepositoryUploads(circleId, recoveryCursor.current);
            if (!result.ok) {
                toast({ title: "Could not check pending uploads", description: result.message, variant: "destructive" });
                return;
            }
            recoveryCursor.current = result.result.nextCursor;
            toast(result.result.remaining
                ? { title: "Some uploads are still pending", description: "Storage stays reserved until their outcome is confirmed." }
                : { title: "No pending uploads" });
            refreshDocuments();
            void loadUsage();
        } catch {
            toast({ title: "Could not check pending uploads", variant: "destructive" });
        } finally {
            setRecovering(false);
        }
    }

    function changeSearch(value: string, immediate = false) {
        setSearch(value);
        const term = value.trim();
        loadDocuments({ ...currentQuery.current, search: term, offset: 0 }, false,
            term && !immediate ? SEARCH_DELAY : 0);
    }

    function changeFolder(id: string) {
        if (id === "bin") {
            if (!permissions.canReview) return;
            setShowBin(true);
            void loadBin(0);
            void loadUsage();
            return;
        }
        setShowBin(false);
        if (id !== currentQuery.current.category) {
            loadDocuments({ ...currentQuery.current, category: id, offset: 0 });
        }
    }

    const categoryNames = new Map(categories.map(({ id, name }) => [id, name]));
    const closeSelection = () => setSelected(undefined);
    const showManagement = permissions.canManage || permissions.canRecycle;

    return (
        <main className="mx-auto grid w-full max-w-6xl gap-5 px-4 py-6 sm:py-8 md:grid-cols-[13rem_minmax(0,1fr)] md:items-start">
            <header className="flex flex-wrap items-center justify-between gap-3 md:col-span-2">
                <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Repository</h1>
                {(permissions.canManage || permissions.canUpload) && (
                    <div className="flex flex-wrap gap-2">
                        {permissions.canManage && (
                            <Button variant="outline" onClick={() => setCategoriesOpen(true)}>
                                <Folder className="mr-2 h-4 w-4" aria-hidden="true" /> Manage categories
                            </Button>
                        )}
                        {permissions.canUpload && (
                            <Button ref={uploadTrigger} onClick={() => setUploadOpen(true)}>
                                <Upload className="mr-2 h-4 w-4" aria-hidden="true" /> Upload files
                            </Button>
                        )}
                    </div>
                )}
            </header>

            {permissions.canReview && usage && (
                <div className="md:col-span-2">
                    {usage.ok ? (
                        <>
                            <RepositoryStorage usage={usage.result} />
                            {permissions.canRecycle && usage.result.reservedBytes > 0 && (
                                <Button size="sm" variant="ghost" disabled={recovering} onClick={() => void checkPendingUploads()}>
                                    {recovering ? "Checking…" : "Check pending uploads"}
                                </Button>
                            )}
                        </>
                    ) : (
                        <ResultsError message={usage.message} retry={() => void loadUsage()} />
                    )}
                </div>
            )}

            <div className="min-w-0 space-y-2">
                <RepositoryFolders categories={categories} counts={counts}
                    selected={showBin ? "bin" : query.category}
                    canReview={permissions.canReview} select={changeFolder} />
                {categoryError && <ResultsError message={categoryError} retry={() => void loadCategories()} />}
            </div>
            {showBin && permissions.canReview ? (
                <section className="min-w-0 space-y-3" aria-label="Recycle bin">
                    <h2 className="text-lg font-semibold">Recycle bin</h2>
                    <p className="text-sm text-muted-foreground">
                        Files can be restored for 30 days unless permanent deletion has started.
                        They count towards storage until cleanup is confirmed.
                    </p>
                    {binLoading ? (
                        <ResultsLoading label="Loading recycled documents" />
                    ) : (
                        recycled &&
                        (!recycled.ok ? (
                            <ResultsError message={recycled.message} retry={() => void loadBin(binOffset)} />
                        ) : (
                            <>
                                {recycled.result.pendingAccounting && (
                                    <p className="text-sm text-muted-foreground" role="status">
                                        Some storage cleanup is still being confirmed.
                                    </p>
                                )}
                                {!recycled.result.documents.length ? (
                                    <p className="rounded-lg border p-6 text-sm text-muted-foreground">
                                        No recycled documents.
                                    </p>
                                ) : (
                                    <ul className="divide-y rounded-lg border bg-card" aria-label="Recycled documents">
                                        {recycled.result.documents.map((document) => {
                                            const deadline = new Date(document.purgeAfter);
                                            const expired = deadline.getTime() <= Date.now();
                                            return (
                                                <li
                                                    key={document.id}
                                                    className="grid items-center gap-3 p-4 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:gap-6"
                                                >
                                                    <div className="min-w-0">
                                                        <p className="break-words font-medium">{document.title}</p>
                                                        <p className="text-sm text-muted-foreground">
                                                            {formatRepositorySize(document.size)}
                                                        </p>
                                                    </div>
                                                    <dl className="grid gap-1 text-sm text-muted-foreground">
                                                        <div>
                                                            <dt className="inline">Deleted </dt>
                                                            <dd className="inline">
                                                                {dates.format(new Date(document.recycledAt))}
                                                            </dd>
                                                        </div>
                                                        <div>
                                                            <dt className="inline">Restore until </dt>
                                                            <dd className="inline">{dates.format(deadline)}</dd>
                                                        </div>
                                                    </dl>
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        {document.cleanupPending ? (
                                                            <span className="text-sm text-muted-foreground">Cleanup pending</span>
                                                        ) : expired ? (
                                                            <span className="text-sm text-muted-foreground">Retention ended</span>
                                                        ) : permissions.canRecycle && (
                                                            <Button variant="outline" size="sm" disabled={!!restoring}
                                                                aria-label={"Restore " + document.title}
                                                                onClick={() => void restore(document.id)}>
                                                                {restoring === document.id ? "Restoring…" : "Restore"}
                                                            </Button>
                                                        )}
                                                        {permissions.canRecycle && (
                                                            <Button variant="ghost" size="sm" disabled={!!restoring}
                                                                aria-label={(document.cleanupPending ? "Retry deletion for " : "Delete permanently ") + document.title}
                                                                onClick={() => setDeleting(document)}>
                                                                {document.cleanupPending ? "Retry deletion" : "Delete permanently"}
                                                            </Button>
                                                        )}
                                                    </div>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                                <PageNavigation
                                    label="Recycle bin pages"
                                    offset={binOffset}
                                    hasMore={recycled.result.hasMore}
                                    change={(offset) => void loadBin(offset)}
                                />
                            </>
                        ))
                    )}
                </section>
            ) : (
                <section className="min-w-0 space-y-4" aria-label="Library">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,11rem)]">
                        <form className="min-w-0 space-y-1" role="search"
                            onSubmit={(event) => {
                                event.preventDefault();
                                changeSearch(search, true);
                            }}>
                            <Label htmlFor="repository-search">Search files</Label>
                            <div className="relative">
                                <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-muted-foreground"
                                    aria-hidden="true" />
                                <Input
                                    id="repository-search"
                                    type="search"
                                    value={search}
                                    placeholder={query.category === "all" ? "Search all files" : "Search this folder"}
                                    maxLength={100}
                                    className="px-9 [&::-webkit-search-cancel-button]:hidden"
                                    onChange={(event) => changeSearch(event.target.value)}
                                />
                                {search && (
                                    <button type="button" aria-label="Clear search"
                                        className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground"
                                        onClick={() => changeSearch("")}>
                                        <X className="h-4 w-4" aria-hidden="true" />
                                    </button>
                                )}
                            </div>
                        </form>
                        <div className="space-y-1">
                            <Label htmlFor="repository-sort">Sort by</Label>
                            <select
                                id="repository-sort"
                                className={repositorySelectClass}
                                value={query.sort}
                                onChange={(event) =>
                                    void loadDocuments({
                                        ...currentQuery.current,
                                        sort: event.target.value as RepositorySort,
                                        offset: 0,
                                    })
                                }
                            >
                                <option value="newest">Latest uploaded</option>
                                <option value="oldest">Oldest uploaded</option>
                                <option value="title">Title</option>
                            </select>
                        </div>
                    </div>

                    {loading ? (
                        <ResultsLoading label="Loading documents" />
                    ) : !documents.ok ? (
                        <ResultsError message={documents.message} retry={refreshDocuments} />
                    ) : (
                        <>
                            {!documents.result.documents.length ? (
                                <div className={"rounded-lg border border-dashed p-8 text-center " +
                                    (dragging ? "border-primary bg-primary/5" : "bg-muted/20")}
                                    onDragOver={permissions.canUpload && query.category === "all" && !query.search
                                        ? (event) => {
                                            if (!event.dataTransfer.types.includes("Files")) return;
                                            event.preventDefault();
                                            setDragging(true);
                                        } : undefined}
                                    onDragLeave={() => setDragging(false)}
                                    onDrop={permissions.canUpload && query.category === "all" && !query.search
                                        ? (event) => {
                                            event.preventDefault();
                                            setDragging(false);
                                            if (!event.dataTransfer.files.length) return;
                                            setDroppedFiles(Array.from(event.dataTransfer.files));
                                            setUploadOpen(true);
                                        } : undefined}>
                                    <FolderOpen className="mx-auto mb-3 h-7 w-7 text-muted-foreground" aria-hidden="true" />
                                    <p className="font-medium">
                                        {query.search ? "No matching files" : "No documents yet"}
                                    </p>
                                    {permissions.canUpload && query.category === "all" && !query.search ? (
                                        <>
                                            <p className="mt-1 text-sm text-muted-foreground">Drag files here to upload</p>
                                            <Button type="button" size="sm" variant="outline" className="mt-3"
                                                onClick={() => setUploadOpen(true)}>
                                                Choose files
                                            </Button>
                                        </>
                                    ) : (
                                        <p className="mt-1 text-sm text-muted-foreground">
                                            {query.search ? "Try a different search or folder." : "Files shared here will appear in this folder."}
                                        </p>
                                    )}
                                </div>
                            ) : (
                                <ul className="divide-y rounded-lg border bg-card" aria-label="Documents">
                                    {documents.result.documents.map((document) => {
                                        const href = privateRepositoryUrl(document.downloadUrl);
                                        return (
                                            <li
                                                key={document.id}
                                                className="flex items-center gap-3 p-3 sm:gap-4 sm:p-4"
                                            >
                                                <FileTile
                                                    document={document}
                                                    preview={() => setSelected({ action: "preview", document })}
                                                />
                                                <div className="min-w-0 flex-1">
                                                    <p className="break-words font-medium">{document.title}</p>
                                                    {document.originalFilename !== document.title && (
                                                        <p className="truncate text-sm text-muted-foreground">
                                                            {document.originalFilename}
                                                        </p>
                                                    )}
                                                    {document.description && (
                                                        <p className="line-clamp-2 whitespace-pre-line break-words text-sm">
                                                            {document.description}
                                                        </p>
                                                    )}
                                                    <p className="break-words text-sm text-muted-foreground">
                                                        {categoryNames.get(document.categoryId ?? "") ??
                                                            "Uncategorised"}{" "}
                                                        · {formatRepositorySize(document.size)}
                                                    </p>
                                                </div>
                                                {href && (
                                                    <Button asChild size="icon" variant="ghost" className="shrink-0">
                                                        <a
                                                            href={href}
                                                            download={document.originalFilename}
                                                            aria-label={"Download " + document.title}
                                                            title="Download"
                                                        >
                                                            <Download className="h-4 w-4" aria-hidden="true" />
                                                        </a>
                                                    </Button>
                                                )}
                                                {showManagement && (
                                                    <DropdownMenu>
                                                        <DropdownMenuTrigger asChild>
                                                            <Button
                                                                size="icon"
                                                                variant="ghost"
                                                                className="shrink-0"
                                                                aria-label={"Actions for " + document.title}
                                                            >
                                                                <MoreHorizontal
                                                                    className="h-4 w-4"
                                                                    aria-hidden="true"
                                                                />
                                                            </Button>
                                                        </DropdownMenuTrigger>
                                                        <DropdownMenuContent align="end">
                                                            {permissions.canManage && (
                                                                <DropdownMenuItem
                                                                    onSelect={() =>
                                                                        setSelected({ action: "edit", document })
                                                                    }
                                                                >
                                                                    Edit details
                                                                </DropdownMenuItem>
                                                            )}
                                                            {permissions.canRecycle && (
                                                                <DropdownMenuItem
                                                                    onSelect={() =>
                                                                        setSelected({ action: "recycle", document })
                                                                    }
                                                                >
                                                                    Move to recycle bin
                                                                </DropdownMenuItem>
                                                            )}
                                                        </DropdownMenuContent>
                                                    </DropdownMenu>
                                                )}
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                            <PageNavigation
                                label="Repository pages"
                                offset={query.offset}
                                hasMore={documents.result.hasMore}
                                change={(offset) => void loadDocuments({ ...currentQuery.current, offset })}
                            />
                        </>
                    )}
                </section>
            )}

            {permissions.canUpload && (
                <RepositoryUploadDialog
                    open={uploadOpen}
                    onOpenChange={setUploadOpen}
                    categories={categories}
                    createCategory={permissions.canManage ? createCategory : undefined}
                    droppedFiles={droppedFiles}
                    submit={(form) => postRepositoryUpload(circleId, form)}
                    restoreFocus={() => uploadTrigger.current?.focus()}
                    onBatchComplete={(successes) => {
                        void loadUsage();
                        if (!successes) return;
                        refreshDocuments();
                        toast({ title: successes === 1 ? "File uploaded" : successes + " files uploaded" });
                    }}
                />
            )}
            {permissions.canManage && categoriesOpen && (
                <RepositoryCategoryDialog
                    categories={categories}
                    close={() => setCategoriesOpen(false)}
                    create={createCategory}
                    rename={async (id, name) => {
                        const result = await renameRepositoryCategory(circleId, id, name);
                        if (result.ok) {
                            categoryRequest.current += 1;
                            setCategories((current) =>
                                current
                                    .map((category) => (category.id === id ? { id, name } : category))
                                    .sort((a, b) => a.name.localeCompare(b.name)),
                            );
                            void loadCategories();
                            toast({ title: "Category renamed" });
                        }
                        return result;
                    }}
                    remove={async (id) => {
                        const result = await deleteRepositoryCategory(circleId, id);
                        if (result.ok) {
                            categoryRequest.current += 1;
                            setCategories((current) => current.filter((category) => category.id !== id));
                            if (currentQuery.current.category === id) {
                                void loadDocuments({ ...currentQuery.current, category: "uncategorised", offset: 0 });
                            } else refreshDocuments();
                            void loadCategories();
                            toast({ title: "Category deleted" });
                        }
                        return result;
                    }}
                />
            )}
            {permissions.canManage && selected?.action === "edit" && (
                <RepositoryEditDialog
                    document={selected.document}
                    categories={categories}
                    close={closeSelection}
                    createCategory={createCategory}
                    save={async (changes) => {
                        const result = await editRepositoryDocument(circleId, selected.document.id, changes);
                        if (result.ok) {
                            refreshDocuments();
                            toast({ title: "Document updated" });
                        }
                        return result;
                    }}
                />
            )}
            {permissions.canRecycle && selected?.action === "recycle" && (
                <RepositoryRecycleDialog
                    document={selected.document}
                    close={closeSelection}
                    recycle={async () => {
                        const result = await recycleRepositoryDocument(circleId, selected.document.id);
                        if (result.ok) {
                            refreshDocuments();
                            void loadUsage();
                            const id = selected.document.id;
                            const { recycleId } = result.result;
                            toast({
                                title: "Moved to recycle bin",
                                action: (
                                    <ToastAction altText={"Restore " + selected.document.title}
                                        onClick={() => void restore(id, recycleId)}>
                                        Undo
                                    </ToastAction>
                                ),
                            });
                        }
                        return result;
                    }}
                />
            )}
            {permissions.canRecycle && deleting && (
                <RepositoryRecycleDialog
                    document={deleting}
                    permanent
                    close={() => setDeleting(undefined)}
                    recycle={async () => {
                        const result = await permanentlyDeleteRepositoryDocument(circleId, deleting.id);
                        if (result.ok) {
                            void loadBin(binOffset, true);
                            void loadUsage();
                            toast(result.result.status === "deleted"
                                ? { title: "Document permanently deleted" }
                                : { title: "Deletion is pending", description: "Storage remains reserved until cleanup is confirmed." });
                        }
                        return result;
                    }}
                />
            )}
            {selected?.action === "preview" && <PreviewDialog document={selected.document} close={closeSelection} />}
        </main>
    );
}
