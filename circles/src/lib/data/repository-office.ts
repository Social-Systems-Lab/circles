import { SaxesParser, type SaxesTagNS } from "saxes";
import { repositoryOfficeTypes } from "./repository-file-types";
import { readRepositoryZip, readRepositoryZipEntry, repositoryPackagePath } from "./repository-zip";

type OfficeType = (typeof repositoryOfficeTypes)[keyof typeof repositoryOfficeTypes];

const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_PACKAGE_METADATA_BYTES = 8 * MAX_METADATA_BYTES;
const MAX_XML_DEPTH = 128;

const contentTypesPart = "[content_types].xml";
const rootRelationshipsPart = "_rels/.rels";
const contentTypesNamespace = "http://schemas.openxmlformats.org/package/2006/content-types";
const relationshipsNamespace = "http://schemas.openxmlformats.org/package/2006/relationships";
const relationshipsType = "application/vnd.openxmlformats-package.relationships+xml";
const officeRelationshipTypes = new Set([
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument",
]);
const formats = {
    [repositoryOfficeTypes.docx]: { root: "document", vocabulary: "wordprocessingml", kind: "document" },
    [repositoryOfficeTypes.xlsx]: { root: "workbook", vocabulary: "spreadsheetml", kind: "sheet" },
    [repositoryOfficeTypes.pptx]: { root: "presentation", vocabulary: "presentationml", kind: "presentation" },
} satisfies Record<OfficeType, { root: string; vocabulary: string; kind: string }>;

function invalid(): never {
    throw new Error("Invalid or unsupported Office package.");
}

function requireOffice(condition: unknown): asserts condition {
    if (!condition) invalid();
}

function parseXml(bytes: Buffer, visit: (tag: SaxesTagNS, depth: number) => void) {
    const bom = bytes.readUInt16BE(0);
    const encoding = bom === 0xfeff ? "utf-16be" : bom === 0xfffe ? "utf-16le" : "utf-8";
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    let depth = 0;
    const parser = new SaxesParser({ xmlns: true });
    parser.on("doctype", invalid);
    parser.on("processinginstruction", invalid);
    parser.on("xmldecl", (decl) => {
        const declared = decl.encoding?.toLowerCase();
        requireOffice(!declared || declared === encoding || (declared === "utf-16" && encoding !== "utf-8"));
    });
    parser.on("opentag", (tag) => {
        requireOffice(++depth <= MAX_XML_DEPTH);
        visit(tag, depth);
    });
    parser.on("closetag", () => {
        depth--;
    });
    parser.write(text).close();
}

const attr = (tag: SaxesTagNS, name: string) => tag.attributes[name]?.value;
const macroDeclaration = /macro|vba/i;

function readContentTypes(bytes: Buffer) {
    const overrides = new Map<string, string>();
    const defaults = new Map<string, string>();
    parseXml(bytes, (tag, depth) => {
        requireOffice(tag.uri === contentTypesNamespace);
        if (depth === 1) {
            requireOffice(tag.local === "Types");
            return;
        }
        const type = attr(tag, "ContentType");
        requireOffice(depth === 2 && type && !macroDeclaration.test(type));
        if (tag.local === "Override") {
            const part = attr(tag, "PartName");
            requireOffice(part && part.startsWith("/"));
            const path = repositoryPackagePath(part.slice(1));
            requireOffice(!overrides.has(path));
            overrides.set(path, type);
        } else {
            const extension = attr(tag, "Extension")?.toLowerCase();
            requireOffice(tag.local === "Default" && extension && !defaults.has(extension));
            defaults.set(extension, type);
        }
    });
    return { overrides, defaults };
}

function readRelationships(bytes: Buffer, packageRoot: boolean) {
    let main: string | undefined;
    const ids = new Set<string>();
    parseXml(bytes, (tag, depth) => {
        requireOffice(tag.uri === relationshipsNamespace);
        if (depth === 1) {
            requireOffice(tag.local === "Relationships");
            return;
        }
        const id = attr(tag, "Id");
        const type = attr(tag, "Type");
        const target = attr(tag, "Target");
        const mode = attr(tag, "TargetMode");
        requireOffice(
            depth === 2 &&
                tag.local === "Relationship" &&
                id &&
                !ids.has(id) &&
                target &&
                type &&
                !macroDeclaration.test(type) &&
                (mode === undefined || mode === "Internal" || mode === "External"),
        );
        ids.add(id);
        if (packageRoot && officeRelationshipTypes.has(type)) {
            requireOffice(!main && mode !== "External");
            main = repositoryPackagePath(target.startsWith("/") ? target.slice(1) : target);
        }
    });
    return main;
}

// Validate the package structure and format. Embedded payloads and external targets are not opened.
export async function isRepositoryOfficePackage(zip: Buffer, type: OfficeType): Promise<boolean> {
    try {
        const entries = readRepositoryZip(zip);
        const { root, vocabulary, kind } = formats[type];
        let metadataBytes = 0;
        const metadata = async (path: string) => {
            const entry = entries.get(path);
            requireOffice(entry && !entry.directory && entry.size <= MAX_METADATA_BYTES);
            metadataBytes += entry.size;
            requireOffice(metadataBytes <= MAX_PACKAGE_METADATA_BYTES);
            return readRepositoryZipEntry(zip, entry);
        };

        const { overrides, defaults } = readContentTypes(await metadata(contentTypesPart));
        const partType = (path: string) => {
            const dot = path.lastIndexOf(".");
            const extension = dot > path.lastIndexOf("/") ? path.slice(dot + 1) : "";
            return overrides.get(path) ?? defaults.get(extension);
        };
        requireOffice(partType(rootRelationshipsPart) === relationshipsType);
        const main = readRelationships(await metadata(rootRelationshipsPart), true);
        requireOffice(main && main !== contentTypesPart && !main.endsWith(".rels"));
        requireOffice(
            overrides.get(main) ===
                "application/vnd.openxmlformats-officedocument." + vocabulary + "." + kind + ".main+xml",
        );
        for (const path of overrides.keys()) requireOffice(entries.get(path)?.directory === false);

        for (const entry of entries.values()) {
            const { path } = entry;
            requireOffice(!/(?:^|\/)(?:vba[^/]*|[^/]*macrosheets?[^/]*)(?:\/|$)/i.test(path));
            if (path === contentTypesPart || path === rootRelationshipsPart) continue;
            const declaredType = partType(path);
            requireOffice(entry.directory || declaredType);
            if (!entry.directory && path.endsWith(".rels")) {
                requireOffice(declaredType === relationshipsType);
                readRelationships(await metadata(path), false);
                continue;
            }
            const bytes = await readRepositoryZipEntry(zip, entry);
            if (path === main) {
                parseXml(bytes, (tag, depth) => {
                    if (depth !== 1) return;
                    requireOffice(
                        tag.local === root &&
                            (tag.uri === "http://schemas.openxmlformats.org/" + vocabulary + "/2006/main" ||
                                tag.uri === "http://purl.oclc.org/ooxml/" + vocabulary + "/main"),
                    );
                });
            }
        }
        return true;
    } catch {
        return false;
    }
}
