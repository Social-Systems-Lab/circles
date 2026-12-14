import { NextRequest, NextResponse } from "next/server";
import { Client as MinioClient } from "minio";
import { getStoredObjectAccess } from "@/lib/data/media-access";
import { isLegacyVerificationObject } from "@/lib/data/storage";

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    return Buffer.concat(chunks);
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
    const { path } = await params;

    // Production storage proxy is intentionally enabled.
    const host = process.env.MINIO_HOST || "127.0.0.1";
    const port = parseInt(process.env.MINIO_PORT || "9000", 10);
    const accessKey = process.env.MINIO_ROOT_USERNAME || "minioadmin";
    const secretKey = process.env.MINIO_ROOT_PASSWORD || "minioadmin";
    const bucket = process.env.MINIO_BUCKET || "circles";

    const objectName = (path || []).join("/");
    if (!objectName) {
        return NextResponse.json({ error: "Missing object path" }, { status: 400 });
    }
    if (isLegacyVerificationObject(objectName)) {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if ((await getStoredObjectAccess(objectName)) === "denied") {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const client = new MinioClient({
        endPoint: host,
        port,
        useSSL: false,
        accessKey,
        secretKey,
    });

    try {
        const stream = await client.getObject(bucket, objectName);
        const buffer = await streamToBuffer(stream);

        const lower = objectName.toLowerCase();
        let rasterType: string | undefined;
        if (/\.jpe?g$/.test(lower) && buffer.toString("hex", 0, 3) === "ffd8ff") {
            rasterType = "image/jpeg";
        } else if (lower.endsWith(".png") && buffer.toString("hex", 0, 8) === "89504e470d0a1a0a") {
            rasterType = "image/png";
        } else if (lower.endsWith(".gif") && /^(GIF87a|GIF89a)$/.test(buffer.toString("latin1", 0, 6))) {
            rasterType = "image/gif";
        } else if (
            lower.endsWith(".webp") &&
            buffer.toString("latin1", 0, 4) === "RIFF" &&
            buffer.toString("latin1", 8, 12) === "WEBP"
        ) {
            rasterType = "image/webp";
        }

        return new NextResponse(new Uint8Array(buffer), {
            status: 200,
            headers: {
                "Content-Type": rasterType ?? "application/octet-stream",
                "Content-Disposition": rasterType ? "inline" : "attachment",
                "Content-Security-Policy": "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
            },
        });
    } catch (err: any) {
        console.error("[storage proxy] failed", { bucket, objectName, host, port, err });
        return NextResponse.json({ error: "Storage fetch failed" }, { status: 502 });
    }
}
