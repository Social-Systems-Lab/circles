import { crc32, inflateRaw, type InflateRaw } from "node:zlib";

const MAX_ENTRIES = 2048;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const MAX_PATH_BYTES = 1024;
const END_RECORD_BYTES = 22;
const CENTRAL_HEADER_BYTES = 46;
const LOCAL_HEADER_BYTES = 30;
const DESCRIPTOR_FLAG = 0x0008;
const UTF8_FLAG = 0x0800;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type ZipEntry = {
    path: string;
    directory: boolean;
    flags: number;
    method: number;
    checksum: number;
    compressedBytes: number;
    size: number;
    localOffset: number;
    name: Buffer;
    dataOffset: number;
};

function requireZip(condition: unknown): asserts condition {
    if (!condition) throw new Error("Invalid or unsupported Repository ZIP.");
}

// Use the same canonical paths for ZIP entries and OPC metadata. Reject ambiguous path spellings.
export function repositoryPackagePath(path: string): string {
    requireZip(path.length > 0 && path.length <= MAX_PATH_BYTES);
    return path
        .split("/")
        .map((part) => {
            const segment = decodeURIComponent(part).normalize("NFC");
            requireZip(
                segment.length > 0 &&
                    !/[/\\:%?*"<>|#\p{Cc}\p{Cf}]/u.test(segment) &&
                    !/[.\s]$/u.test(segment) &&
                    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
            );
            return segment.toLowerCase();
        })
        .join("/");
}

function findEndRecord(zip: Buffer): number {
    const last = zip.length - END_RECORD_BYTES;
    for (let offset = last; offset >= Math.max(0, last - 0xffff); offset--) {
        if (
            zip.readUInt32LE(offset) === 0x06054b50 &&
            offset + END_RECORD_BYTES + zip.readUInt16LE(offset + 20) === zip.length
        ) {
            return offset;
        }
    }
    throw new Error("Missing ZIP directory.");
}

function checkExtraFields(zip: Buffer, start: number, end: number) {
    for (let offset = start; offset < end; ) {
        requireZip(offset + 4 <= end);
        const id = zip.readUInt16LE(offset);
        // ZIP64, AES and alternate Unicode filenames are outside the accepted subset.
        requireZip(id !== 0x0001 && id !== 0x9901 && id !== 0x7075);
        offset += 4 + zip.readUInt16LE(offset + 2);
        requireZip(offset <= end);
    }
}

export function readRepositoryZip(zip: Buffer) {
    const end = findEndRecord(zip);
    const count = zip.readUInt16LE(end + 10);
    const directoryOffset = zip.readUInt32LE(end + 16);
    requireZip(
        zip.readUInt32LE(end + 4) === 0 &&
            zip.readUInt16LE(end + 8) === count &&
            count > 0 &&
            count <= MAX_ENTRIES &&
            directoryOffset + zip.readUInt32LE(end + 12) === end,
    );

    const entries = new Map<string, ZipEntry>();
    let cursor = directoryOffset;
    let expanded = 0;
    for (let i = 0; i < count; i++) {
        const nameStart = cursor + CENTRAL_HEADER_BYTES;
        requireZip(nameStart <= end && zip.readUInt32LE(cursor) === 0x02014b50);
        const flags = zip.readUInt16LE(cursor + 8);
        const method = zip.readUInt16LE(cursor + 10);
        const compressedBytes = zip.readUInt32LE(cursor + 20);
        const size = zip.readUInt32LE(cursor + 24);
        const nameLength = zip.readUInt16LE(cursor + 28);
        const nameEnd = nameStart + nameLength;
        const extraEnd = nameEnd + zip.readUInt16LE(cursor + 30);
        const next = extraEnd + zip.readUInt16LE(cursor + 32);
        const localOffset = zip.readUInt32LE(cursor + 42);
        expanded += size;
        requireZip(
            (method === 0 || method === 8) &&
                (flags & ~(UTF8_FLAG | DESCRIPTOR_FLAG | (method === 8 ? 0x0006 : 0))) === 0 &&
                (method !== 0 || compressedBytes === size) &&
                size <= MAX_ENTRY_BYTES &&
                expanded <= MAX_UNPACKED_BYTES &&
                nameLength > 0 &&
                nameLength <= MAX_PATH_BYTES &&
                next <= end &&
                zip.readUInt16LE(cursor + 34) === 0 &&
                localOffset + LOCAL_HEADER_BYTES + compressedBytes <= directoryOffset,
        );
        checkExtraFields(zip, nameEnd, extraEnd);
        const name = zip.subarray(nameStart, nameEnd);
        requireZip((flags & UTF8_FLAG) !== 0 || name.every((byte) => byte < 128));
        const decoded = utf8.decode(name);
        const directory = decoded.endsWith("/");
        const path = repositoryPackagePath(directory ? decoded.slice(0, -1) : decoded);
        const attributes = zip.readUInt32LE(cursor + 38);
        const mode = (attributes >>> 16) & 0xf000;
        requireZip(
            !entries.has(path) &&
                (mode === 0 || mode === (directory ? 0x4000 : 0x8000)) &&
                (!(attributes & 0x10) || directory) &&
                (!directory || size === 0),
        );
        entries.set(path, {
            path,
            directory,
            flags,
            method,
            compressedBytes,
            size,
            localOffset,
            name,
            checksum: zip.readUInt32LE(cursor + 16),
            dataOffset: 0,
        });
        cursor = next;
    }
    requireZip(cursor === end);

    const localEntries = [...entries.values()].sort((a, b) => a.localOffset - b.localOffset);
    requireZip(localEntries[0].localOffset === 0);
    for (const [index, entry] of localEntries.entries()) {
        const { localOffset: start, flags, method, checksum, compressedBytes, size, name } = entry;
        const limit = localEntries[index + 1]?.localOffset ?? directoryOffset;
        const nameStart = start + LOCAL_HEADER_BYTES;
        const nameEnd = nameStart + zip.readUInt16LE(start + 26);
        const dataStart = nameEnd + zip.readUInt16LE(start + 28);
        const dataEnd = dataStart + compressedBytes;
        requireZip(
            dataEnd <= limit &&
                zip.readUInt32LE(start) === 0x04034b50 &&
                zip.readUInt16LE(start + 6) === flags &&
                zip.readUInt16LE(start + 8) === method &&
                zip.subarray(nameStart, nameEnd).equals(name),
        );
        checkExtraFields(zip, nameEnd, dataStart);
        const declared = [zip.readUInt32LE(start + 14), zip.readUInt32LE(start + 18), zip.readUInt32LE(start + 22)];
        const expected = [checksum, compressedBytes, size];
        if (flags & DESCRIPTOR_FLAG) {
            requireZip(declared.every((value, i) => value === 0 || value === expected[i]));
            const descriptor = limit - dataEnd === 16 ? dataEnd + 4 : dataEnd;
            requireZip(
                descriptor + 12 === limit &&
                    (descriptor === dataEnd || zip.readUInt32LE(dataEnd) === 0x08074b50) &&
                    expected.every((value, i) => zip.readUInt32LE(descriptor + i * 4) === value),
            );
        } else {
            requireZip(dataEnd === limit && declared.every((value, i) => value === expected[i]));
        }
        entry.dataOffset = dataStart;

        // A file cannot also act as an ancestor directory of another part.
        for (let slash = entry.path.indexOf("/"); slash !== -1; slash = entry.path.indexOf("/", slash + 1)) {
            requireZip(entries.get(entry.path.slice(0, slash))?.directory !== false);
        }
    }
    return entries;
}

export async function readRepositoryZipEntry(zip: Buffer, entry: ZipEntry): Promise<Buffer> {
    const compressed = zip.subarray(entry.dataOffset, entry.dataOffset + entry.compressedBytes);
    let bytes = compressed;
    if (entry.method === 8) {
        bytes = await new Promise<Buffer>((resolve, reject) => {
            inflateRaw(compressed, { maxOutputLength: Math.max(1, entry.size), info: true }, (error, output) => {
                if (error) return reject(error);
                // With info=true Node returns the output and the inflater's actual input consumption.
                const { buffer, engine } = output as unknown as { buffer: Buffer; engine: InflateRaw };
                if (engine.bytesWritten !== compressed.length) return reject(new Error("Trailing ZIP entry data."));
                resolve(buffer);
            });
        });
    }
    requireZip(bytes.length === entry.size && crc32(bytes) === entry.checksum);
    return bytes;
}
