import { resolveAuthenticatedViewerDid } from "@/lib/auth/authenticated-viewer";
import type { canAccessRepository } from "@/lib/data/repository-access";
import { RepositoryError } from "@/lib/data/repository-catalog";
import type { createRepositoryUploads } from "@/lib/data/repository-upload";
import { assertSameOriginMutation } from "@/lib/push/csrf";
import { repositoryIdSchema } from "@/models/repository";
import { readUpload, uploadBoundary, UploadBodyError } from "./multipart";

// One active upload per Node worker across all circles, with no application wait queue.
// Two concurrent 25 MiB uploads previously added up to 279 MiB RSS. Replicas need separate edge limits.
let busy = false;

function trustedMutation(request: Request) {
    if (process.env.NODE_ENV !== "production") return assertSameOriginMutation(request).ok;
    // Never fall back to Host or forwarded headers when the canonical production URL is missing.
    try {
        const origin = new URL(process.env.CIRCLES_URL ?? "");
        if (origin.protocol !== "https:" || origin.username || origin.password) return false;
        return assertSameOriginMutation(request, { NODE_ENV: "production", CIRCLES_URL: origin.origin }).ok;
    } catch {
        return false;
    }
}

const headers = { "Cache-Control": "private, no-store" };

function failure(status: number, message = "Repository unavailable.") {
    return Response.json({ ok: false, message }, { status, headers });
}

type Dependencies = {
    idleMs?: number;
    authenticate: () => Promise<string | undefined>;
    authorize: typeof canAccessRepository;
    upload: ReturnType<typeof createRepositoryUploads>["upload"];
};

export function createRepositoryUploadHandler({ authenticate, authorize, upload, idleMs = 15_000 }: Dependencies) {
    return async (request: Request, { params }: { params: Promise<{ circleId: string }> }) => {
        try {
            // API routes bypass the page middleware, including its maintenance gate.
            if (process.env.NEXT_PUBLIC_MAINTENANCE_MODE === "true") return failure(503);
            if (!trustedMutation(request)) return failure(403);
            const viewer = await resolveAuthenticatedViewerDid(authenticate);
            if (typeof viewer !== "string" || !viewer) return failure(401);

            const { circleId } = await params;
            // The canonical policy checks the backend flag, circle opt-in, lifecycle and current role.
            // The upload service rechecks permission after the body arrives and before publication.
            if (
                !repositoryIdSchema.safeParse(circleId).success ||
                !(await authorize(viewer, circleId, { action: "upload" }))
            ) {
                return failure(404);
            }

            const boundary = uploadBoundary(request);
            if (busy) return failure(429, "Upload capacity reached. Please retry shortly.");
            busy = true;
            try {
                const { file, values } = await readUpload(request, boundary, idleMs);
                if (request.signal.aborted) return failure(400);
                // Keep the slot through validation, private storage and accounting. Never race a live PUT.
                const result = await upload(viewer, circleId, file, values);
                return Response.json({ ok: true, result }, { headers });
            } finally {
                busy = false;
            }
        } catch (error) {
            // Never return driver errors, private object keys or parser diagnostics.
            if (error instanceof UploadBodyError) return failure(error.status, error.message);
            if (error instanceof RepositoryError && error.message === "Repository unavailable.") return failure(404);
            return error instanceof RepositoryError ? failure(400, error.message) : failure(500);
        }
    };
}
