import { make, type PartInfo } from "multipasta";
import { z } from "zod";
import { repositoryDescription, repositoryTitle } from "@/lib/data/repository-catalog";
import { repositoryIdSchema } from "@/models/repository";
import { getRepositoryFilenameType, REPOSITORY_MAX_FILE_BYTES } from "@/lib/data/repository-file-types";
import { readRepositoryUploadForm } from "@/lib/data/repository-upload";

const overhead = 64 * 1024;
const blockSize = 64 * 1024;
const scanSize = 16 * 1024;
const maxBody = REPOSITORY_MAX_FILE_BYTES + overhead;
// Three UTF-8 bytes per UTF-16 code unit. The service also checks the decoded values.
const fieldLimits = new Map<string, { bytes: number; schema: z.ZodType }>([
    ["requestId", { bytes: 36, schema: z.uuid() }],
    ["title", { bytes: 600, schema: repositoryTitle }],
    ["description", { bytes: 12000, schema: repositoryDescription }],
    ["categoryId", { bytes: 24, schema: repositoryIdSchema }],
]);
const invalid = () => new UploadBodyError(400, "Invalid Repository upload.");
const tooLarge = () => new UploadBodyError(413, "Upload request is too large.");

export class UploadBodyError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

export function uploadBoundary(request: Request) {
    const type = request.headers.get("content-type") ?? "";
    if (type.split(";", 1)[0].trim().toLowerCase() !== "multipart/form-data") {
        throw new UploadBodyError(415, "Expected a multipart upload.");
    }
    // Exactly one RFC 2046 boundary. Never let the parser choose between conflicting parameters.
    const match =
        /^multipart\/form-data\s*;\s*boundary=(?:"([a-z0-9'()+_,.\/:=? -]{1,70})"|([a-z0-9'+_.-]{1,70}))$/i.exec(type);
    const boundary = match?.[1] ?? match?.[2];
    if (!boundary || boundary.endsWith(" ")) throw invalid();
    const length = request.headers.get("content-length");
    if (!request.body || (length !== null && !/^\d+$/.test(length))) throw invalid();
    if (Number(length) > maxBody) throw tooLarge();
    return boundary;
}

// Keep delimiter suffixes together even when CRLF or the final "--" spans two reads.
// Multipasta locates and parses the parts. Require browser framing, without preamble or epilogue.
function framedWriter(boundary: string, write: (data: Uint8Array) => void) {
    const marker = Buffer.from("\r\n--" + boundary);
    let carry = Buffer.from("\r\n");
    let opening = true;
    let closed = false;
    let parts = 0;
    return {
        push(chunk: Uint8Array) {
            const data = carry.length
                ? Buffer.concat([carry, chunk])
                : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
            if (closed) {
                if (data.length > 2 || !Buffer.from("\r\n").subarray(0, data.length).equals(data)) throw invalid();
                carry = Buffer.from(data);
                return;
            }
            if (opening && !data.subarray(0, marker.length).equals(marker.subarray(0, data.length))) throw invalid();
            let offset = 0;
            let index: number;
            while ((index = data.indexOf(marker, offset)) !== -1) {
                offset = index + marker.length;
                if (data.length < offset + 2) {
                    offset = index;
                    break;
                }
                const suffix = data.toString("latin1", offset, offset + 2);
                if (suffix === "--") {
                    closed = true;
                    offset += 2;
                    break;
                }
                if (suffix !== "\r\n" || ++parts > fieldLimits.size + 1) throw invalid();
            }
            if (!closed && index === -1) {
                // A partial delimiter can only begin at a CR in the last marker.length bytes.
                const last = data.lastIndexOf(13);
                offset =
                    last >= offset && marker.subarray(0, data.length - last).equals(data.subarray(last))
                        ? last
                        : data.length;
            }
            if (offset > 0) {
                write(data.subarray(opening ? 2 : 0, offset));
                opening = false;
            }
            carry = Buffer.from(data.subarray(offset));
            if (closed && (carry.length > 2 || !Buffer.from("\r\n").subarray(0, carry.length).equals(carry)))
                throw invalid();
        },
        finish(form: FormData) {
            // A delimiter without complete part headers may be skipped by the parser.
            if (!closed || carry.length === 1 || parts !== Array.from(form.keys()).length) throw invalid();
        },
    };
}

export async function readUpload(request: Request, boundary: string, idleMs: number) {
    const form = new FormData();
    let bytes = 0;
    let fileBytes = 0;
    let finished = false;

    function startPart(info: PartInfo) {
        const { name, filename, headers } = info;
        if (
            finished ||
            info.contentDisposition !== "form-data" ||
            form.has(name) ||
            Object.keys(headers).some(
                (key) => !["content-disposition", "content-type"].includes(key) || Array.isArray(headers[key]),
            )
        )
            throw invalid();
        const disposition = headers["content-disposition"] as string;
        if (!/^form-data;\s*name="[^"]+"(?:;\s*filename="[^"]+")?$/i.test(disposition.trim())) throw invalid();
        if (name === "file") {
            if (!filename || !getRepositoryFilenameType(filename)) throw invalid();
            // Coalesce tiny chunks so a fragmented upload cannot retain millions of buffers.
            const blocks: Uint8Array<ArrayBuffer>[] = [];
            return (chunk: Uint8Array | null) => {
                if (chunk === null) {
                    if (!fileBytes) throw invalid();
                    const remainder = fileBytes % blockSize;
                    if (remainder) blocks[blocks.length - 1] = blocks[blocks.length - 1].subarray(0, remainder);
                    form.set("file", new File(blocks, filename, { type: info.contentType }));
                    return;
                }
                if (fileBytes + chunk.length > REPOSITORY_MAX_FILE_BYTES) {
                    throw new UploadBodyError(413, "Invalid upload or file exceeds 25 MiB.");
                }
                while (chunk.length) {
                    const offset = fileBytes % blockSize;
                    if (!offset) blocks.push(new Uint8Array(blockSize));
                    const part = chunk.subarray(0, blockSize - offset);
                    blocks[blocks.length - 1].set(part, offset);
                    fileBytes += part.length;
                    chunk = chunk.subarray(part.length);
                }
            };
        }
        const limit = fieldLimits.get(name);
        if (!limit || filename !== undefined || info.contentType !== "text/plain") throw invalid();
        const data = new Uint8Array(limit.bytes);
        let used = 0;
        return (chunk: Uint8Array | null) => {
            if (chunk === null) {
                const value = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, used));
                if (!limit.schema.safeParse(value).success) throw invalid();
                form.set(name, value);
            } else {
                if (used + chunk.length > limit.bytes) throw tooLarge();
                data.set(chunk, used);
                used += chunk.length;
            }
        };
    }

    const parser = make({
        headers: { "content-type": 'multipart/form-data; boundary="' + boundary + '"' },
        maxParts: fieldLimits.size + 1,
        maxTotalSize: maxBody,
        // Stream fields too, so duplicate names and per-field byte limits fail before the next part.
        isFile: () => true,
        onFile: startPart,
        onField: () => {
            throw invalid();
        },
        onError: (error) => {
            if (error._tag === "BadHeaders" && error.error.reason === "HeaderTooLarge") throw tooLarge();
            throw invalid();
        },
        onDone: () => {
            finished = true;
        },
    });
    const framing = framedWriter(boundary, parser.write);
    const reader = request.body!.getReader();
    const cancel = () => {
        void reader.cancel().catch(() => {});
    };
    let timedOut = false;
    const expire = () => {
        timedOut = true;
        cancel();
    };
    const deadline = setTimeout(expire, 120_000);
    const idle = setTimeout(expire, idleMs);
    request.signal.addEventListener("abort", cancel, { once: true });
    try {
        while (true) {
            if (request.signal.aborted) throw invalid();
            const { value, done } = await reader.read();
            if (timedOut) throw new UploadBodyError(408, "Upload timed out.");
            if (request.signal.aborted) throw invalid();
            if (done) break;
            if (!value.length) continue;
            idle.refresh();
            if (bytes + value.length > maxBody) throw tooLarge();
            // Bound work between checks even if the transport supplies one huge chunk.
            for (let at = 0; at < value.length; at += scanSize) {
                const chunk = value.subarray(at, at + scanSize);
                bytes += chunk.length;
                framing.push(chunk);
                // Allow only a possible split delimiter while the parser is still reading file bytes.
                if (bytes - fileBytes > overhead + (finished ? 0 : boundary.length + 6)) throw tooLarge();
            }
        }
        parser.end();
        framing.finish(form);
        const length = request.headers.get("content-length");
        if (!finished || !form.has("requestId") || (length !== null && Number(length) !== bytes)) throw invalid();
        if (bytes - fileBytes > overhead) throw tooLarge();
        return readRepositoryUploadForm(form);
    } catch (error) {
        cancel();
        throw error instanceof UploadBodyError ? error : invalid();
    } finally {
        clearTimeout(idle);
        clearTimeout(deadline);
        request.signal.removeEventListener("abort", cancel);
        reader.releaseLock();
    }
}
