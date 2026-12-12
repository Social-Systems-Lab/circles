import { crc32, deflateRawSync } from "node:zlib";

type Entry = {
    path: string;
    content?: string | Buffer;
    method?: number;
    descriptor?: "signed" | "unsigned";
    flags?: number;
    mode?: number;
    declaredSize?: number;
    checksum?: number;
    compressed?: Buffer;
};

export function officeTestZip(entries: Entry[]) {
    const local: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
        const name = Buffer.from(entry.path);
        const bytes = Buffer.from(entry.content ?? "");
        const method = entry.method ?? 8;
        const compressed = entry.compressed ?? (method === 8 ? deflateRawSync(bytes) : bytes);
        const size = entry.declaredSize ?? bytes.length;
        const crc = entry.checksum ?? crc32(bytes);
        const flags = 0x800 | (entry.flags ?? 0) | (entry.descriptor ? 8 : 0);
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(flags, 6);
        header.writeUInt16LE(method, 8);
        header.writeUInt16LE(name.length, 26);
        local.push(header, name, compressed);
        let length = header.length + name.length + compressed.length;
        if (entry.descriptor) {
            const extra = entry.descriptor === "signed" ? 4 : 0;
            const descriptor = Buffer.alloc(12 + extra);
            if (extra) descriptor.writeUInt32LE(0x08074b50);
            descriptor.writeUInt32LE(crc, extra);
            descriptor.writeUInt32LE(compressed.length, extra + 4);
            descriptor.writeUInt32LE(size, extra + 8);
            local.push(descriptor);
            length += descriptor.length;
        } else {
            header.writeUInt32LE(crc, 14);
            header.writeUInt32LE(compressed.length, 18);
            header.writeUInt32LE(size, 22);
        }

        const directory = Buffer.alloc(46);
        directory.writeUInt32LE(0x02014b50);
        directory.writeUInt16LE(0x0314, 4);
        directory.writeUInt16LE(20, 6);
        directory.writeUInt16LE(flags, 8);
        directory.writeUInt16LE(method, 10);
        directory.writeUInt32LE(crc, 16);
        directory.writeUInt32LE(compressed.length, 20);
        directory.writeUInt32LE(size, 24);
        directory.writeUInt16LE(name.length, 28);
        directory.writeUInt32LE((entry.mode ?? 0) * 65536, 38);
        directory.writeUInt32LE(offset, 42);
        central.push(directory, name);
        offset += length;
    }

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(
        central.reduce((total, part) => total + part.length, 0),
        12,
    );
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, ...central, end]);
}

const contentPrefix = "application/vnd.openxmlformats-officedocument.";
export const officeExamples = {
    docx: {
        mime: contentPrefix + "wordprocessingml.document",
        vocabulary: "wordprocessingml",
        path: "word/document.xml",
        root: "<document xmlns='NAMESPACE'><body><p/></body></document>",
    },
    xlsx: {
        mime: contentPrefix + "spreadsheetml.sheet",
        vocabulary: "spreadsheetml",
        path: "xl/workbook.xml",
        root: "<workbook xmlns='NAMESPACE'><sheets/></workbook>",
    },
    pptx: {
        mime: contentPrefix + "presentationml.presentation",
        vocabulary: "presentationml",
        path: "ppt/presentation.xml",
        root: "<presentation xmlns='NAMESPACE'><sldIdLst/></presentation>",
    },
} as const;
export type OfficeExample = keyof typeof officeExamples;
export const officeExamplesList = Object.keys(officeExamples) as OfficeExample[];

export function officeTestEntries(format: OfficeExample, strict = false) {
    const { mime, vocabulary, path, root } = officeExamples[format];
    const relationshipBase = strict
        ? "http://purl.oclc.org/ooxml/officeDocument/relationships/"
        : "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
    const vocabularyNamespace = strict
        ? "http://purl.oclc.org/ooxml/" + vocabulary + "/main"
        : "http://schemas.openxmlformats.org/" + vocabulary + "/2006/main";
    return [
        {
            path: "[Content_Types].xml",
            content:
                '<?xml version="1.0" encoding="UTF-8"?>' +
                '<ct:Types xmlns:ct="http://schemas.openxmlformats.org/package/2006/content-types">' +
                '<ct:Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
                '<ct:Default Extension="xml" ContentType="application/xml"/>' +
                '<ct:Override PartName="/' +
                path +
                '" ContentType="' +
                mime +
                '.main+xml"/></ct:Types>',
            method: 0,
        },
        {
            path: "_rels/.rels",
            content:
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
                '<Relationship Id="rId1" Type="' +
                relationshipBase +
                'officeDocument" Target="' +
                path +
                '"/></Relationships>',
        },
        { path, content: root.replace("NAMESPACE", vocabularyNamespace) },
    ];
}
