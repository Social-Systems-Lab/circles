"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Plus, Upload, X } from "lucide-react";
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
import { REPOSITORY_FILE_ACCEPT, REPOSITORY_MAX_BATCH_FILES } from "@/lib/data/repository-file-types";
import {
    addUploadFiles,
    formatRepositorySize,
    submitUploadBatch,
    type CategoryMutation,
    type LibraryCategory,
    type UploadItem,
    type UploadResult,
} from "./repository-ui";
import { CategoryOptions, repositorySelectClass } from "./repository-management";

type Props = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    categories: LibraryCategory[];
    createCategory: (name: string) => Promise<CategoryMutation>;
    submit: (data: FormData) => Promise<UploadResult>;
    onBatchComplete: (successes: number) => void;
    restoreFocus: () => void;
};

export function RepositoryUploadDialog({
    open,
    onOpenChange,
    categories,
    createCategory,
    submit,
    onBatchComplete,
    restoreFocus,
}: Props) {
    const [queue, setQueue] = useState<UploadItem[]>([]);
    const [selectionError, setSelectionError] = useState("");
    const [busy, setBusy] = useState(false);
    const [addingCategory, setAddingCategory] = useState(false);
    const [categoryName, setCategoryName] = useState("");
    const [categoryMessage, setCategoryMessage] = useState("");
    const [categoryBusy, setCategoryBusy] = useState(false);
    const [dragging, setDragging] = useState(false);
    const running = useRef(false);
    const input = useRef<HTMLInputElement>(null);
    const formId = useId();
    const locked = busy || categoryBusy;

    const update = (requestId: string, patch: Partial<UploadItem>) => {
        setQueue((current) => current.map((item) => (item.requestId === requestId ? { ...item, ...patch } : item)));
    };

    function selectFiles(files: FileList | File[]) {
        if (locked || running.current || !files.length) return;
        const { next, errors } = addUploadFiles(queue, Array.from(files));
        setQueue(next);
        setSelectionError(errors.join(" "));
    }

    async function upload(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (locked || running.current) return;
        if (queue.some((item) => item.status === "pending" && !item.title.trim())) {
            setSelectionError("Enter a title for each file before uploading.");
            return;
        }
        running.current = true;
        setBusy(true);
        setSelectionError("");
        try {
            onBatchComplete(await submitUploadBatch(queue, submit, update));
        } finally {
            running.current = false;
            setBusy(false);
        }
    }

    async function addCategory() {
        if (locked || !categoryName.trim()) return;
        setCategoryBusy(true);
        setCategoryMessage("");
        try {
            const result = await createCategory(categoryName.trim());
            setCategoryMessage(result.ok ? "Category added to the choices below." : result.message);
            if (result.ok) setCategoryName("");
        } catch {
            setCategoryMessage("Could not create the category.");
        } finally {
            setCategoryBusy(false);
        }
    }

    const canSubmit = queue.some((item) => item.status === "pending" || item.status === "failed");
    const isRetry = !queue.some((item) => item.status === "pending") && canSubmit;

    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                if (locked || running.current) return;
                if (!next) {
                    setDragging(false);
                    if (queue.every((item) => item.status === "successful")) setQueue([]);
                }
                onOpenChange(next);
            }}
        >
            <DialogContent
                className="max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-xl overflow-y-auto"
                onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    restoreFocus();
                }}
            >
                <DialogHeader>
                    <DialogTitle>Upload files</DialogTitle>
                    <DialogDescription>
                        Add up to {REPOSITORY_MAX_BATCH_FILES} files, 25 MiB each. Supported types are PDF, DOCX,
                        XLSX, PPTX, TXT, CSV, JPEG, PNG, WebP and GIF.
                    </DialogDescription>
                </DialogHeader>
                <form onSubmit={upload} className="space-y-4">
                    <input
                        ref={input}
                        type="file"
                        multiple
                        accept={REPOSITORY_FILE_ACCEPT}
                        hidden
                        onChange={(event) => {
                            if (event.target.files) selectFiles(event.target.files);
                            event.target.value = "";
                        }}
                    />
                    <div
                        className={
                            "rounded-lg border border-dashed p-5 text-center " +
                            (dragging ? "border-primary bg-primary/5" : "bg-muted/30")
                        }
                        onDragOver={(event) => {
                            event.preventDefault();
                            if (!locked) setDragging(true);
                        }}
                        onDragLeave={() => setDragging(false)}
                        onDrop={(event) => {
                            event.preventDefault();
                            setDragging(false);
                            selectFiles(event.dataTransfer.files);
                        }}
                    >
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => input.current?.click()}
                            disabled={locked || queue.length >= REPOSITORY_MAX_BATCH_FILES}
                        >
                            <Upload className="mr-2 h-4 w-4" aria-hidden="true" />
                            Choose files
                        </Button>
                        <p className="mt-2 text-sm text-muted-foreground">or drag and drop files here</p>
                    </div>
                    {selectionError && (
                        <p className="text-sm text-destructive" role="alert">
                            {selectionError}
                        </p>
                    )}
                    {queue.some(({ status }) => status === "pending") && (
                        <div>
                            <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={locked}
                                aria-expanded={addingCategory}
                                aria-controls={formId + "-new-category"}
                                onClick={() => setAddingCategory(!addingCategory)}
                            >
                                <Plus className="mr-2 h-4 w-4" aria-hidden="true" /> New category
                            </Button>
                            {addingCategory && (
                                <div id={formId + "-new-category"} className="mt-2 flex flex-wrap items-end gap-2">
                                    <div className="min-w-40 flex-1 space-y-1">
                                        <Label htmlFor={formId + "-category-name"}>Category name</Label>
                                        <Input
                                            id={formId + "-category-name"}
                                            value={categoryName}
                                            maxLength={100}
                                            disabled={locked}
                                            onChange={(event) => setCategoryName(event.target.value)}
                                            onKeyDown={(event) => {
                                                if (event.key === "Enter") {
                                                    event.preventDefault();
                                                    void addCategory();
                                                }
                                            }}
                                        />
                                    </div>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        disabled={locked || !categoryName.trim()}
                                        onClick={() => void addCategory()}
                                    >
                                        Add category
                                    </Button>
                                </div>
                            )}
                            {categoryMessage && (
                                <p className="mt-1 text-sm text-muted-foreground" role="status">
                                    {categoryMessage}
                                </p>
                            )}
                        </div>
                    )}
                    <ul className="space-y-3" aria-label="Files to upload">
                        {queue.map((item) => {
                            const id = formId + "-" + item.requestId;
                            const editable = !locked && item.status === "pending";
                            const status = {
                                pending: "Pending",
                                uploading: "Uploading…",
                                successful: "Uploaded",
                                failed: "Failed",
                            }[item.status];
                            return (
                                <li key={item.requestId} className="space-y-2 rounded-lg border p-3">
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0 break-words text-sm">
                                            <p className="font-medium">{item.file.name}</p>
                                            <p className="text-muted-foreground">
                                                {formatRepositorySize(item.file.size)} ·{" "}
                                                <span role="status">{status}</span>
                                            </p>
                                        </div>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon"
                                            disabled={locked}
                                            aria-label={"Remove " + item.file.name}
                                            onClick={() => {
                                                setQueue((current) =>
                                                    current.filter((file) => file.requestId !== item.requestId),
                                                );
                                                setSelectionError("");
                                            }}
                                        >
                                            <X className="h-4 w-4" aria-hidden="true" />
                                        </Button>
                                    </div>
                                    {item.status === "pending" && (
                                        <div className="grid gap-2 sm:grid-cols-2">
                                            <div className="space-y-1">
                                                <Label htmlFor={id + "-title"}>Title</Label>
                                                <Input
                                                    id={id + "-title"}
                                                    value={item.title}
                                                    maxLength={200}
                                                    required
                                                    disabled={!editable}
                                                    onChange={(event) =>
                                                        update(item.requestId, { title: event.target.value })
                                                    }
                                                />
                                            </div>
                                            <div className="space-y-1">
                                                <Label htmlFor={id + "-category"}>Category</Label>
                                                <select
                                                    id={id + "-category"}
                                                    className={repositorySelectClass}
                                                    value={item.categoryId}
                                                    disabled={!editable}
                                                    onChange={(event) =>
                                                        update(item.requestId, { categoryId: event.target.value })
                                                    }
                                                >
                                                    <CategoryOptions categories={categories} />
                                                </select>
                                            </div>
                                            <div className="space-y-1 sm:col-span-2">
                                                <Label htmlFor={id + "-description"}>Description (optional)</Label>
                                                <Textarea
                                                    id={id + "-description"}
                                                    rows={2}
                                                    value={item.description}
                                                    maxLength={4000}
                                                    disabled={!editable}
                                                    onChange={(event) =>
                                                        update(item.requestId, { description: event.target.value })
                                                    }
                                                />
                                            </div>
                                        </div>
                                    )}
                                    {item.error && (
                                        <p className="break-words text-sm text-destructive" role="alert">
                                            {item.error}
                                        </p>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                    <DialogFooter>
                        <Button
                            type="button"
                            variant="outline"
                            disabled={locked}
                            onClick={() => {
                                if (queue.every((item) => item.status === "successful")) setQueue([]);
                                onOpenChange(false);
                            }}
                        >
                            Close
                        </Button>
                        <Button type="submit" disabled={locked || !canSubmit}>
                            {busy ? "Uploading…" : isRetry ? "Retry failed files" : "Upload files"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
