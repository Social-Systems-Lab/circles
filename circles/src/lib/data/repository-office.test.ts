import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { REPOSITORY_MAX_FILE_BYTES, validateRepositoryFile } from "./repository-file-policy";
import { officeExamples, officeExamplesList, officeTestEntries, officeTestZip } from "./repository-office-fixtures";

const docx = (entries = officeTestEntries("docx")) => officeTestZip(entries);
const validateDocx = (bytes: Buffer) => validateRepositoryFile("sample.docx", bytes);
const MiB = 1024 * 1024;

test("accepts ordinary and Strict DOCX, XLSX and PPTX and supplies their canonical MIME types", async () => {
    for (const format of officeExamplesList) {
        const { mime } = officeExamples[format];
        const ordinary = officeTestEntries(format);
        for (const [bytes, declared] of [
            [officeTestZip(ordinary), mime],
            [officeTestZip(officeTestEntries(format, true)), "application/octet-stream"],
            [officeTestZip(ordinary.map((entry) => ({ ...entry, descriptor: "signed" }))), undefined],
            [officeTestZip(ordinary.map((entry) => ({ ...entry, descriptor: "unsigned" }))), undefined],
        ] as const) {
            assert.deepEqual(await validateRepositoryFile("sample." + format, bytes, declared), {
                contentType: mime,
                size: bytes.length,
            });
        }
    }
});

test("rejects generic ZIP, declared MIME mismatches and packages for another application", async () => {
    const generic = officeTestZip([{ path: "notes.txt", content: "Synthetic text" }]);
    const office = docx();
    for (const format of officeExamplesList) {
        assert.equal(await validateRepositoryFile("generic." + format, generic), null);
    }
    assert.equal(await validateRepositoryFile("sample.zip", office), null);
    assert.equal(await validateRepositoryFile("sample.xlsx", office, officeExamples.xlsx.mime), null);
    assert.equal(await validateRepositoryFile("sample.docx", office, "text/plain"), null);
    assert.equal(await validateRepositoryFile("sample.docx", office, officeExamples.pptx.mime), null);
});

test("rejects macro formats and VBA or legacy macro parts, MIME declarations and relationships", async () => {
    const office = docx();
    for (const extension of ["docm", "xlsm", "pptm"]) {
        assert.equal(await validateRepositoryFile("macro." + extension, office), null);
    }
    for (const path of ["word/VbAProject.BIN", "xl/macrosheets/item.xml"]) {
        assert.equal(await validateDocx(officeTestZip([...officeTestEntries("docx"), { path }])), null);
    }

    const macroMain = officeTestEntries("docx");
    macroMain[0].content = macroMain[0].content.replace(
        officeExamples.docx.mime + ".main+xml",
        "application/vnd.ms-word.document.macroEnabled.main+xml",
    );
    assert.equal(await validateDocx(docx(macroMain)), null);

    const macroType = officeTestEntries("docx");
    macroType[0].content = macroType[0].content.replace(
        "</ct:Types>",
        '<ct:Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/></ct:Types>',
    );
    assert.equal(await validateDocx(docx(macroType)), null);
    const rel =
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="data.bin"/>' +
        "</Relationships>";
    assert.equal(
        await validateDocx(
            officeTestZip([...officeTestEntries("docx"), { path: "word/_rels/document.xml.rels", content: rel }]),
        ),
        null,
    );
});

test("rejects malformed ZIP records, extra deflate data, encryption and unsupported compression", async () => {
    const office = docx();
    const wrongLocalName = Buffer.from(office);
    wrongLocalName[30] = 0x61;
    const base = officeTestEntries("docx");
    for (const bytes of [
        office.subarray(0, office.length - 1),
        wrongLocalName,
        officeTestZip([...base, { path: "extra.xml", content: "plain", checksum: 0 }]),
        officeTestZip([...base, { path: "extra.xml", content: "plain", flags: 1 }]),
        officeTestZip([...base, { path: "extra.xml", content: "plain", flags: 0x40 }]),
        officeTestZip([...base, { path: "extra.xml", content: "plain", method: 99 }]),
        officeTestZip([
            ...base,
            {
                path: "extra.xml",
                content: "plain",
                compressed: Buffer.concat([deflateRawSync("plain"), Buffer.from("trailing")]),
            },
        ]),
        Buffer.from("d0cf11e0a1b11ae1", "hex"), // Compound file signature used by password-protected Office packages.
    ]) {
        assert.equal(await validateDocx(bytes), null);
    }
});

test("requires consistent package metadata and fully well-formed, correctly namespaced main XML", async () => {
    const base = officeTestEntries("docx");
    const externalMain = officeTestEntries("docx");
    externalMain[1].content = externalMain[1].content.replace(
        "<Relationship Id=",
        '<Relationship TargetMode="External" Id=',
    );
    const duplicateMain = officeTestEntries("docx");
    duplicateMain[0].content = duplicateMain[0].content.replace(
        "</ct:Types>",
        '<ct:Override PartName="/word/document.xml" ContentType="' +
            officeExamples.docx.mime +
            '.main+xml"/></ct:Types>',
    );
    for (const entries of [
        base.slice(1),
        [base[0], base[2]],
        base.slice(0, 2),
        externalMain,
        duplicateMain,
        [...base, { path: "undeclared.txt", content: "Synthetic note" }],
        [base[0], base[1], { ...base[2], content: "<document xmlns='urn:unrelated'/>" }],
        [base[0], base[1], { ...base[2], content: base[2].content.replace("</document>", "") }],
        [base[0], base[1], { ...base[2], content: "<!DOCTYPE document>" + base[2].content }],
    ]) {
        assert.equal(await validateDocx(docx(entries)), null);
    }
});

test("rejects unsafe, ambiguous and conflicting paths and symlinks", async () => {
    const base = officeTestEntries("docx");
    for (const path of [
        "../outside.xml",
        "/absolute.xml",
        "C:/absolute.xml",
        "word\\other.xml",
        "word//other.xml",
        "word/%2e%2E/other.xml",
        "word/%2fother.xml",
        "word/%252e/other.xml",
        "word/other.xml.",
        "word/nul.txt",
        "WORD/DOCUMENT.XML",
        "word/document.xml/other.xml",
    ]) {
        assert.equal(await validateDocx(officeTestZip([...base, { path }])), null, path);
    }
    assert.equal(
        await validateDocx(officeTestZip([...base, { path: "word/link.xml", content: "document.xml", mode: 0xa000 }])),
        null,
    );
});

test("enforces input, expanded-size, metadata and entry-count budgets", async () => {
    const base = officeTestEntries("docx");
    const excessiveCount = Array.from({ length: 2046 }, (_, i) => ({ path: "part-" + i, method: 0 }));
    const excessiveTotal = Array.from({ length: 4 }, (_, i) => ({ path: "part-" + i, declaredSize: 32 * MiB }));
    const excessiveMetadata = base.map((entry, index) => (index === 1 ? { ...entry, declaredSize: MiB + 1 } : entry));
    for (const bytes of [
        Buffer.alloc(REPOSITORY_MAX_FILE_BYTES + 1),
        officeTestZip([...base, ...excessiveCount]),
        officeTestZip([...base, ...excessiveTotal]),
        officeTestZip(excessiveMetadata),
        officeTestZip([...base, { path: "expanded-data.xml", declaredSize: 32 * MiB + 1 }]),
        officeTestZip([...base, { path: "expanded-data.xml", declaredSize: 10, content: "A".repeat(4096) }]),
    ]) {
        assert.equal(await validateDocx(bytes), null);
    }
});
