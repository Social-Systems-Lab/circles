import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { REPOSITORY_MAX_FILE_BYTES, validateRepositoryFile } from "./repository-file-policy";

const pdfSource = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
const pdf = Buffer.from(
    pdfSource +
        "xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \n" +
        "trailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n" +
        pdfSource.length +
        "\n%%EOF\n",
);
const csv = 'name,description\r\n"Example","Quoted, ""multi\r\nline"""\r\n';

test("accepts bounded PDF, UTF-8 text and well-formed CSV", async () => {
    for (const [name, contentType, bytes] of [
        ["reference.pdf", "application/pdf", pdf],
        ["notes.txt", "text/plain", Buffer.from("\ufeffCafé notes\n")],
        ["records.csv", "text/csv", Buffer.from(csv)],
    ] as const) {
        assert.deepEqual(await validateRepositoryFile(name, bytes), { contentType, size: bytes.length });
    }
    const maximum = Buffer.alloc(REPOSITORY_MAX_FILE_BYTES, 0x41);
    assert.deepEqual(await validateRepositoryFile("maximum.txt", maximum), {
        contentType: "text/plain",
        size: maximum.length,
    });
    assert.equal(await validateRepositoryFile("oversized.txt", Buffer.alloc(REPOSITORY_MAX_FILE_BYTES + 1)), null);
});

test("detects four raster formats by signature and decoding", async () => {
    for (const format of ["jpeg", "png", "webp", "gif"] as const) {
        const image = await sharp({
            create: { width: 2, height: 2, channels: 3, background: "#123456" },
        })
            .toFormat(format)
            .toBuffer();
        assert.deepEqual(await validateRepositoryFile("picture." + format, image), {
            contentType: "image/" + format,
            size: image.length,
        });
        assert.equal(await validateRepositoryFile("fake.pdf", image), null);
        const truncated = image.subarray(0, Math.floor(image.length / 2));
        assert.equal(await validateRepositoryFile("truncated." + format, truncated), null);
    }
});

test("rejects archives, unsupported formats, mismatches and malformed or active-text signatures", async () => {
    const genericArchive = Buffer.from("504b0304", "hex");
    for (const [name, content] of [
        ["archive.zip", genericArchive],
        ["generic.docx", genericArchive],
        ["generic.xlsx", genericArchive],
        ["generic.pptx", genericArchive],
        ["generic.odt", genericArchive],
        ["generic.ods", genericArchive],
        ["generic.odp", genericArchive],
        ["macro.docm", genericArchive],
        ["macro.xlsm", genericArchive],
        ["macro.pptm", genericArchive],
        ["program.exe", "MZ"],
        ["script.js", "console.log('test')"],
        ["video.mp4", "video"],
        ["audio.mp3", "ID3"],
        ["active.htm", "<html>"],
        ["active.svg", "<svg/>"],
        ["page.txt", "\ufeff<html>"],
        ["script.txt", "#!/bin/sh\n"],
        ["binary.txt", Buffer.from([0, 1, 2, 250])],
        ["bad.csv", 'a,b\n"broken,field'],
        ["bad.csv", "a,b\n1,2,3"],
        ["fake.pdf", "%PDF-1.4\n%%EOF\n"],
        ["fake.pdf", pdf.subarray(0, pdf.length - 5)],
        ["fake.png", "plain text"],
        ["../../unsafe.txt", "plain text"],
    ] as const) {
        assert.equal(
            await validateRepositoryFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content)),
            null,
            name,
        );
    }
    assert.equal(await validateRepositoryFile("reference.pdf", pdf, "text/html"), null);
    assert.equal(await validateRepositoryFile("valid.txt", Buffer.from(""), "text/plain"), null);
});
