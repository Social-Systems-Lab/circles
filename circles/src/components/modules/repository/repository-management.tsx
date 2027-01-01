"use client";

import { useId, useState, type FormEvent } from "react";
import { Folder, HardDrive, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
    formatRepositorySize,
    repositoryStorageState,
    type CategoryMutation,
    type LibraryCategory,
    type LibraryDocument,
    type LibraryUsage,
} from "./repository-ui";

type Mutation = { ok: true } | { ok: false; message: string };

export const repositorySelectClass =
    "h-10 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const dialogClass = "max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto";

export function CategoryOptions({ categories }: { categories: LibraryCategory[] }) {
    return (
        <>
            <option value="">Uncategorised</option>
            {categories.map(({ id, name }) => (
                <option key={id} value={id}>
                    {name}
                </option>
            ))}
        </>
    );
}

export function InlineRepositoryCategory({
    create,
    onCreated,
    disabled,
    onBusyChange,
}: {
    create: (name: string) => Promise<CategoryMutation>;
    onCreated?: (category: LibraryCategory) => void;
    disabled: boolean;
    onBusyChange: (busy: boolean) => void;
}) {
    const inputId = useId();
    const [open, setOpen] = useState(false);
    const [name, setName] = useState("");
    const [error, setError] = useState("");

    async function add() {
        if (disabled || !name.trim()) return;
        onBusyChange(true);
        setError("");
        try {
            const result = await create(name.trim());
            if (!result.ok) {
                setError(result.message);
                return;
            }
            onCreated?.(result.result);
            setName("");
            setOpen(false);
        } catch {
            setError("Could not create the category.");
        } finally {
            onBusyChange(false);
        }
    }

    return (
        <div>
            <Button type="button" size="sm" variant="ghost" disabled={disabled}
                aria-expanded={open} onClick={() => setOpen(!open)}>
                <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" /> New category
            </Button>
            {open && (
                <div className="mt-2 flex flex-wrap items-end gap-2">
                    <div className="min-w-40 flex-1 space-y-1">
                        <Label htmlFor={inputId}>Category name</Label>
                        <Input
                            id={inputId}
                            value={name}
                            maxLength={100}
                            disabled={disabled}
                            onChange={(event) => setName(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                    event.preventDefault();
                                    void add();
                                }
                            }}
                        />
                    </div>
                    <Button type="button" variant="outline" disabled={disabled || !name.trim()}
                        onClick={() => void add()}>
                        Add category
                    </Button>
                    {error && <p role="alert" className="basis-full text-sm text-destructive">{error}</p>}
                </div>
            )}
        </div>
    );
}

export function RepositoryEditDialog({
    document,
    categories,
    close,
    save,
    createCategory,
}: {
    document: LibraryDocument;
    categories: LibraryCategory[];
    close: () => void;
    createCategory: (name: string) => Promise<CategoryMutation>;
    save: (changes: { title: string; description: string | null; categoryId: string | null }) => Promise<Mutation>;
}) {
    const fields = useId();
    const [title, setTitle] = useState(document.title);
    const [description, setDescription] = useState(document.description ?? "");
    const [categoryId, setCategoryId] = useState(document.categoryId ?? "");
    const [saving, setSaving] = useState(false);
    const [categoryBusy, setCategoryBusy] = useState(false);
    const busy = saving || categoryBusy;
    const [error, setError] = useState("");

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || !title.trim()) return;
        setSaving(true);
        setError("");
        try {
            const result = await save({
                title: title.trim(),
                description: description.trim() || null,
                categoryId: categoryId || null,
            });
            if (result.ok) close();
            else setError(result.message);
        } catch {
            setError("Could not save changes.");
        } finally {
            setSaving(false);
        }
    }

    return (
        <Dialog
            open
            onOpenChange={(next) => {
                if (!next && !busy) close();
            }}
        >
            <DialogContent className={dialogClass}>
                <DialogHeader>
                    <DialogTitle>Edit document</DialogTitle>
                    <DialogDescription>{document.originalFilename}</DialogDescription>
                </DialogHeader>
                <form onSubmit={submit} className="space-y-4">
                    <div className="space-y-1">
                        <Label htmlFor={fields + "-title"}>Title</Label>
                        <Input
                            id={fields + "-title"}
                            maxLength={200}
                            required
                            value={title}
                            disabled={busy}
                            onChange={(event) => setTitle(event.target.value)}
                        />
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor={fields + "-description"}>Description</Label>
                        <Textarea
                            id={fields + "-description"}
                            rows={3}
                            maxLength={4000}
                            value={description}
                            disabled={busy}
                            onChange={(event) => setDescription(event.target.value)}
                        />
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor={fields + "-category"}>Category</Label>
                        <select
                            id={fields + "-category"}
                            className={repositorySelectClass}
                            value={categoryId}
                            disabled={busy}
                            onChange={(event) => setCategoryId(event.target.value)}
                        >
                            <CategoryOptions categories={categories} />
                        </select>
                        <InlineRepositoryCategory
                            create={createCategory}
                            disabled={busy}
                            onBusyChange={setCategoryBusy}
                            onCreated={({ id }) => setCategoryId(id)}
                        />
                    </div>
                    {error && (
                        <p role="alert" className="text-sm text-destructive">
                            {error}
                        </p>
                    )}
                    <DialogFooter>
                        <Button type="button" variant="outline" disabled={busy} onClick={close}>
                            Cancel
                        </Button>
                        <Button type="submit" disabled={busy || !title.trim()}>
                            {busy ? "Saving…" : "Save changes"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

export function RepositoryCategoryDialog({
    categories,
    close,
    create,
    rename,
    remove,
}: {
    categories: LibraryCategory[];
    close: () => void;
    create: (name: string) => Promise<CategoryMutation>;
    rename: (id: string, name: string) => Promise<Mutation>;
    remove: (id: string) => Promise<Mutation>;
}) {
    const nameId = useId();
    const [action, setAction] = useState<{ type: "rename" | "delete"; category: LibraryCategory }>();
    const [name, setName] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const deleting = action?.type === "delete";

    function reset() {
        setAction(undefined);
        setName("");
        setError("");
    }

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || (!deleting && !name.trim())) return;
        setBusy(true);
        setError("");
        try {
            const result =
                action?.type === "delete"
                    ? await remove(action.category.id)
                    : action?.type === "rename"
                      ? await rename(action.category.id, name.trim())
                      : await create(name.trim());
            if (result.ok) reset();
            else setError(result.message);
        } catch {
            setError("Could not update the categories.");
        } finally {
            setBusy(false);
        }
    }

    return (
        <Dialog
            open
            onOpenChange={(next) => {
                if (!next && !busy) close();
            }}
        >
            <DialogContent className={dialogClass}>
                <DialogHeader>
                    <DialogTitle>Manage categories</DialogTitle>
                    <DialogDescription>Organise files into categories.</DialogDescription>
                </DialogHeader>
                <ul aria-label="Categories" className="max-h-64 divide-y overflow-y-auto rounded-md border">
                    {!categories.length && <li className="p-3 text-sm text-muted-foreground">No categories yet.</li>}
                    {categories.map((category) => (
                        <li
                            key={category.id}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                        >
                            <div className="flex min-w-0 items-center gap-2">
                                <Folder className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <span className="break-all">{category.name}</span>
                            </div>
                            <div className="flex gap-1">
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={busy}
                                    aria-label={"Rename " + category.name}
                                    onClick={() => {
                                        setAction({ type: "rename", category });
                                        setName(category.name);
                                        setError("");
                                    }}
                                >
                                    Rename
                                </Button>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={busy}
                                    aria-label={"Delete " + category.name}
                                    onClick={() => {
                                        setAction({ type: "delete", category });
                                        setError("");
                                    }}
                                >
                                    Delete
                                </Button>
                            </div>
                        </li>
                    ))}
                </ul>
                <form onSubmit={submit} className="space-y-3">
                    {deleting ? (
                        <div className="rounded-md border border-destructive/30 p-3 text-sm">
                            <p className="font-medium">Delete {action.category.name}?</p>
                            <p>Its documents will remain in the Repository under Uncategorised.</p>
                        </div>
                    ) : (
                        <div className="space-y-1">
                            <Label htmlFor={nameId}>{action ? "Rename category" : "New category"}</Label>
                            <Input
                                id={nameId}
                                value={name}
                                maxLength={100}
                                required
                                disabled={busy}
                                onChange={(event) => setName(event.target.value)}
                            />
                        </div>
                    )}
                    {error && (
                        <p role="alert" className="text-sm text-destructive">
                            {error}
                        </p>
                    )}
                    <DialogFooter>
                        <Button type="button" variant="outline" disabled={busy} onClick={action ? reset : close}>
                            {action ? "Cancel" : "Close"}
                        </Button>
                        <Button
                            type="submit"
                            variant={deleting ? "destructive" : "default"}
                            disabled={busy || (!deleting && !name.trim())}
                        >
                            {busy ? "Saving…" : deleting ? "Delete category" : action ? "Save name" : "Create category"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

export function RepositoryRecycleDialog({
    document,
    close,
    recycle,
    permanent = false,
}: {
    document: Pick<LibraryDocument, "title">;
    close: () => void;
    recycle: () => Promise<Mutation>;
    permanent?: boolean;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
            const result = await recycle();
            if (result.ok) close();
            else setError(result.message);
        } catch {
            setError(permanent ? "Could not confirm permanent deletion." : "Could not move the document to the recycle bin.");
        } finally {
            setBusy(false);
        }
    }

    return (
        <Dialog
            open
            onOpenChange={(next) => {
                if (!next && !busy) close();
            }}
        >
            <DialogContent className={dialogClass}>
                <DialogHeader>
                    <DialogTitle>{permanent ? "Delete permanently?" : "Move to recycle bin?"}</DialogTitle>
                    <DialogDescription>
                        {permanent
                            ? "Permanently delete " + document.title + "? You cannot undo this through the Repository."
                            : "Members will lose access to " + document.title + ". It will still count towards storage."}
                    </DialogDescription>
                </DialogHeader>
                <form onSubmit={submit} className="space-y-3">
                    {error && (
                        <p role="alert" className="text-sm text-destructive">
                            {error}
                        </p>
                    )}
                    <DialogFooter>
                        <Button type="button" variant="outline" disabled={busy} onClick={close}>
                            Cancel
                        </Button>
                        <Button type="submit" variant="destructive" disabled={busy}>
                            {permanent
                                ? busy ? "Deleting…" : "Delete permanently"
                                : busy ? "Moving…" : "Move to recycle bin"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

export function RepositoryStorage({ usage }: { usage: LibraryUsage }) {
    const { used, portions, warning } = repositoryStorageState(usage);
    return (
        <section aria-label="Repository storage" className="space-y-1.5 rounded-lg border bg-card px-3 py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                    <HardDrive className="h-4 w-4 text-muted-foreground" aria-hidden="true" /> Storage
                </h2>
                <p className="text-sm text-muted-foreground">
                    {formatRepositorySize(used)} used of {formatRepositorySize(usage.allowanceBytes)} ·{" "}
                    {formatRepositorySize(usage.availableBytes)} remaining
                </p>
            </div>
            <div
                role="progressbar"
                aria-label="Storage used"
                aria-valuemax={Math.max(usage.allowanceBytes, 1)}
                aria-valuenow={Math.min(used, usage.allowanceBytes)}
                className="flex h-1.5 overflow-hidden rounded-full bg-muted"
            >
                {["bg-primary", "bg-amber-500", "bg-slate-500"].map((color, index) => (
                    <span key={color} className={color} style={{ width: portions[index] + "%" }} />
                ))}
            </div>
            <p className="flex flex-wrap gap-x-4 text-xs text-muted-foreground">
                <span>
                    <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
                    Active {formatRepositorySize(usage.activeBytes)}
                </span>
                <span>
                    <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
                    Recycle bin {formatRepositorySize(usage.recycledBytes)}
                </span>
                {usage.reservedBytes > 0 && (
                    <span>
                        <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-slate-500" aria-hidden="true" />
                        Reserved {formatRepositorySize(usage.reservedBytes)}
                    </span>
                )}
            </p>
            {warning && (
                <p className="text-sm font-medium text-amber-800 dark:text-amber-300" role="status">
                    {warning}
                </p>
            )}
        </section>
    );
}
