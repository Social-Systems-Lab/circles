export const REPOSITORY_MAX_FILE_BYTES = 25 * 1024 * 1024;

const fileTypes = {
    pdf: "application/pdf",
    txt: "text/plain",
    csv: "text/csv",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
} as const;

export const repositoryContentTypes = [
    "application/pdf",
    "text/plain",
    "text/csv",
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
] as const satisfies readonly (typeof fileTypes)[keyof typeof fileTypes][];

export function getRepositoryFilenameType(name: string) {
    if (name.length > 255 || name.trim() !== name || /[/\\\p{Cc}\p{Cs}]/u.test(name)) return undefined;
    const extension = /\.([a-z]+)$/i.exec(name)?.[1].toLowerCase();
    return extension && Object.hasOwn(fileTypes, extension)
        ? fileTypes[extension as keyof typeof fileTypes]
        : undefined;
}

const startsWith = (bytes: Buffer, prefix: Buffer): boolean => bytes.subarray(0, prefix.length).equals(prefix);

function isPdf(bytes: Buffer): boolean {
    if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.toString("latin1", 0, 10))) return false;
    const tail = bytes.toString("latin1", Math.max(0, bytes.length - 2048));
    const trailer = /(?:^|[\r\n])startxref[ \t\r\n]+(\d{1,10})[ \t\r\n]+%%EOF[ \t\r\n]*$/.exec(tail);
    if (!trailer) return false;
    const offset = Number(trailer[1]);
    if (offset < 9 || offset >= bytes.length - (tail.length - trailer.index)) return false;

    const xref = bytes.toString("latin1", offset, Math.min(offset + 4096, bytes.length));
    if (
        /^xref[ \t]*(?:\r\n?|\n)[ \t\r\n]*\d{1,10}[ \t]+\d{1,10}(?:\r\n?|\n)\d{10}[ \t]+\d{5}[ \t]+[nf][ \t]*(?:\r\n?|\n)/.test(
            xref,
        )
    ) {
        return true;
    }
    const dictionary = xref.split(/[\r\n]stream[\r\n]/, 1)[0];
    return (
        /^\d+[ \t]+\d+[ \t]+obj\s*<</.test(dictionary) &&
        /\/Type[\t\n\f\r ]*\/XRef(?=[\t\n\f\r />])/.test(dictionary) &&
        dictionary.length < xref.length
    );
}

function isCsv(text: string): boolean {
    let state: "start" | "field" | "quoted" | "closed" = "start";
    let width = 0;
    let fields = 1;

    for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (state === "quoted") {
            if (character === '"') state = "closed";
            continue;
        }
        if (state === "closed" && character === '"') {
            state = "quoted";
            continue;
        }
        if (character === "," || character === "\n" || character === "\r") {
            if (character === ",") {
                fields += 1;
            } else {
                if (fields < 2 || (width && fields !== width)) return false;
                width = fields;
                fields = 1;
                if (character === "\r" && text[index + 1] === "\n") index += 1;
                if (index === text.length - 1) return true;
            }
            state = "start";
            continue;
        }
        if (state === "closed" || (state === "field" && character === '"')) return false;
        state = character === '"' ? "quoted" : "field";
    }

    return state !== "quoted" && fields >= 2 && (!width || fields === width);
}

function isText(bytes: Buffer, csv: boolean): boolean {
    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const start = text.trimStart();
        if (!start || /^(?:<|#!|%PDF-)/.test(start) || /(?![\r\n\t])\p{Cc}/u.test(text)) {
            return false;
        }
        return !csv || isCsv(text);
    } catch {
        return false;
    }
}

const imageSignatures = {
    jpeg: (bytes: Buffer) =>
        startsWith(bytes, Buffer.from("ffd8ff", "hex")) && bytes.subarray(-2).equals(Buffer.from("ffd9", "hex")),
    png: (bytes: Buffer) =>
        startsWith(bytes, Buffer.from("89504e470d0a1a0a", "hex")) &&
        bytes.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex")),
    webp: (bytes: Buffer) =>
        bytes.length >= 12 &&
        bytes.toString("latin1", 0, 4) === "RIFF" &&
        bytes.readUInt32LE(4) + 8 === bytes.length &&
        bytes.toString("latin1", 8, 12) === "WEBP",
    gif: (bytes: Buffer) => /^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6)) && bytes.at(-1) === 0x3b,
};

async function isRasterImage(bytes: Buffer, format: keyof typeof imageSignatures): Promise<boolean> {
    if (!imageSignatures[format](bytes)) return false;

    const { default: sharp } = await import("sharp");
    const pixelLimit = 16_000_000;
    try {
        const image = sharp(bytes, { animated: true, failOn: "warning", limitInputPixels: pixelLimit });
        const { format: detected, width, height, pageHeight, pages = 1 } = await image.metadata();
        if (
            detected !== format ||
            !width ||
            !height ||
            pages > 256 ||
            width * (pageHeight ?? height) * pages > pixelLimit
        ) {
            return false;
        }

        await image.raw({ depth: "uchar" }).toBuffer();
        return true;
    } catch {
        return false;
    }
}

export async function validateRepositoryFile(originalFilename: string, bytes: Buffer, declaredType?: string) {
    if (!bytes.length || bytes.length > REPOSITORY_MAX_FILE_BYTES) return null;
    const contentType = getRepositoryFilenameType(originalFilename);
    if (!contentType) return null;
    const mime = declaredType?.split(";", 1)[0].trim().toLowerCase();
    if (
        mime &&
        mime !== "application/octet-stream" &&
        mime !== contentType &&
        !(contentType === "text/csv" && (mime === "text/plain" || mime === "application/vnd.ms-excel")) &&
        !(contentType === "image/jpeg" && mime === "image/jpg")
    ) {
        return null;
    }

    let valid: boolean;
    switch (contentType) {
        case "application/pdf":
            valid = isPdf(bytes);
            break;
        case "text/plain":
        case "text/csv":
            valid = isText(bytes, contentType === "text/csv");
            break;
        default:
            valid = await isRasterImage(bytes, contentType.slice(6) as keyof typeof imageSignatures);
    }
    return valid ? { contentType, size: bytes.length } : null;
}
