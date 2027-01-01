import type { IncomingMessage } from "node:http";
import { getStorageBuckets } from "./bucket-privacy";
import { getStoredObjectAccess } from "./media-access";
import { isLegacyVerificationObject, publicMediaClient } from "./storage";

const securityHeaders = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
};

function rasterType(name: string, prefix: Buffer) {
    const lower = name.toLowerCase();
    if (/\.jpe?g$/.test(lower) && prefix.toString("hex", 0, 3) === "ffd8ff") return "image/jpeg";
    if (lower.endsWith(".png") && prefix.toString("hex", 0, 8) === "89504e470d0a1a0a") return "image/png";
    if (lower.endsWith(".gif") && /^(GIF87a|GIF89a)$/.test(prefix.toString("latin1", 0, 6))) return "image/gif";
    if (
        lower.endsWith(".webp") &&
        prefix.toString("latin1", 0, 4) === "RIFF" &&
        prefix.toString("latin1", 8, 12) === "WEBP"
    )
        return "image/webp";
}

function precondition(headers: Headers, etag: string, modified: number) {
    const match = headers.get("if-match");
    const none = headers.get("if-none-match");
    const matches = (tags: string, weak: boolean) =>
        tags === "*" || tags.split(",").some((t) => (weak ? t.trim().replace(/^W\//, "") : t.trim()) === etag);
    if (match !== null ? !matches(match, false) : modified > Date.parse(headers.get("if-unmodified-since") ?? ""))
        return 412;
    if (none !== null ? matches(none, true) : modified <= Date.parse(headers.get("if-modified-since") ?? ""))
        return 304;
}

function singleRange(value: string, size: number) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
    if (!match || !size) return null;
    const first = Number(match[1]);
    const last = Number(match[2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
    const start = match[1] ? first : Math.max(0, size - last);
    const end = match[1] && match[2] ? Math.min(last, size - 1) : size - 1;
    return start <= end ? { start, end } : null;
}

// The SDK returns the HTTP response as a Readable. Check the actual response
// before using the stat validators or interpreting bytes as a requested range.
async function openObject(
    bucket: string,
    key: string,
    etag: string,
    size: number,
    start: number,
    length: number,
    signal: AbortSignal,
) {
    signal.throwIfAborted();
    const partial = length !== size;
    const source = (
        partial
            ? await publicMediaClient.getPartialObject(bucket, key, start, length)
            : await publicMediaClient.getObject(bucket, key)
    ) as IncomingMessage;
    if (
        signal.aborted ||
        source.headers?.etag !== etag ||
        Number(source.headers["content-length"]) !== length ||
        (partial
            ? source.statusCode !== 206 ||
              source.headers["content-range"] !== `bytes ${start}-${start + length - 1}/${size}`
            : source.statusCode !== 200)
    ) {
        source.destroy();
        throw new Error("Unexpected storage response");
    }
    const abort = () => source.destroy();
    signal.addEventListener("abort", abort, { once: true });
    source.once("close", () => signal.removeEventListener("abort", abort));
    return source;
}

// Read only enough chunks to inspect the first 12 bytes. Replay those chunks
// unchanged, then pull from the same response on downstream demand.
async function streamObject(source: IncomingMessage, length: number, signal: AbortSignal, head: boolean) {
    const iterator = source[Symbol.asyncIterator]();
    let remaining = length;
    async function next() {
        const { done, value } = await iterator.next();
        if (signal.aborted || (done ? remaining !== 0 : !value.length || value.length > remaining))
            throw new Error("Incomplete media response");
        if (done) return null;
        remaining -= value.length;
        return value as Buffer;
    }

    const queued: Buffer[] = [];
    const prefix = Buffer.alloc(Math.min(12, length));
    let offset = 0;
    while (offset < prefix.length) {
        const chunk = await next();
        if (!chunk) throw new Error("Missing media prefix");
        offset += chunk.copy(prefix, offset);
        queued.push(chunk);
    }
    if (head) {
        source.destroy();
        return { prefix, body: null };
    }
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                signal.throwIfAborted();
                const chunk = queued.shift() ?? (await next());
                if (chunk) controller.enqueue(chunk);
                else controller.close();
            } catch {
                source.destroy();
                controller.error(new Error("Media stream interrupted"));
            }
        },
        cancel() {
            source.destroy();
        },
    });
    return { prefix, body };
}

export async function servePublicMedia(
    request: Request,
    { params }: { params: Promise<{ path: string[] }> },
): Promise<Response> {
    const head = request.method === "HEAD";
    const failure = (status: number) =>
        new Response(head ? null : JSON.stringify({ error: status === 404 ? "Not found" : "Storage fetch failed" }), {
            status,
            headers: { ...securityHeaders, "Content-Type": "application/json" },
        });
    let source: IncomingMessage | undefined;
    try {
        const bucket = getStorageBuckets()?.publicBucket;
        const objectName = (await params).path.join("/");
        if (
            !bucket ||
            !objectName ||
            isLegacyVerificationObject(objectName) ||
            (await getStoredObjectAccess(objectName)) !== "public"
        )
            return failure(404);

        const { signal, headers: incoming } = request;
        signal.throwIfAborted();
        const stat = await publicMediaClient.statObject(bucket, objectName);
        signal.throwIfAborted();
        const { size, lastModified } = stat;
        if (!Number.isSafeInteger(size) || size < 0 || !stat.etag || !Number.isFinite(lastModified.getTime()))
            return failure(502);
        const etag = `"${stat.etag}"`;
        const modified = lastModified.toUTCString();
        const headers = new Headers({
            ...securityHeaders,
            "Accept-Ranges": "bytes",
            ETag: etag,
            "Last-Modified": modified,
        });
        const status = precondition(incoming, etag, Date.parse(modified));
        if (status) return new Response(null, { status, headers });

        const range = incoming.get("range");
        const ifRange = incoming.get("if-range");
        let start = 0;
        let length = size;
        if (!head && range !== null && (ifRange === null || ifRange === etag || ifRange === modified)) {
            const bounds = singleRange(range, size);
            if (!bounds) {
                headers.set("Content-Range", `bytes */${size}`);
                return new Response(null, { status: 416, headers });
            }
            start = bounds.start;
            length = bounds.end - start + 1;
            headers.set("Content-Range", `bytes ${start}-${bounds.end}/${size}`);
        }

        let body: ReadableStream<Uint8Array> | null = null;
        let type: string | undefined;
        if (length && (!head || /\.(?:jpe?g|png|gif|webp)$/i.test(objectName))) {
            const readLength = head ? Math.min(12, size) : length;
            source = await openObject(bucket, objectName, etag, size, start, readLength, signal);
            const result = await streamObject(source, readLength, signal, head);
            body = result.body;
            // A signature found in the middle of an object never authorizes inline delivery.
            if (start === 0) type = rasterType(objectName, result.prefix);
        }
        headers.set("Content-Length", String(length));
        headers.set("Content-Type", type ?? "application/octet-stream");
        headers.set("Content-Disposition", type ? "inline" : "attachment");
        return new Response(body, { status: headers.has("Content-Range") ? 206 : 200, headers });
    } catch (error) {
        source?.destroy();
        const code = (error as { code?: string })?.code;
        return failure(code === "NoSuchKey" || code === "NotFound" ? 404 : 502);
    }
}
