import assert from "node:assert/strict";
import sharp from "sharp";
import { prepareCirclePicture } from "./circle-picture";

const raster = {
    create: { width: 2, height: 3, channels: 4 as const, background: { r: 15, g: 30, b: 45, alpha: 0.5 } },
};
const fixture = (bytes: Buffer, type: string) => new File([new Uint8Array(bytes)], "untrusted-name.svg", { type });
const read = async (file: File) => sharp(Buffer.from(await file.arrayBuffer())).metadata();

async function animated(format: "gif" | "webp", frames: number) {
    const rgba = Buffer.alloc(frames * 4);
    for (let frame = 0; frame < frames; frame++) {
        rgba.set([frame % 256, 10, 200, frame % 2 ? 0 : 255], frame * 4);
    }
    return sharp(rgba, { raw: { width: 1, height: frames, channels: 4, pageHeight: 1 } })
        .toFormat(format, {
            loop: 2,
            delay: Array.from({ length: frames }, (_, i) => (i % 2 ? 150 : 60)),
            keepDuplicateFrames: true,
            lossless: true,
        })
        .toBuffer();
}

async function main() {
    for (const format of ["jpeg", "png", "webp", "gif"] as const) {
        const bytes = await sharp(raster).toFormat(format).toBuffer();
        const mediaType = `image/${format}`;
        const result = await prepareCirclePicture(fixture(bytes, mediaType));
        const metadata = await read(result);
        assert.equal(result.type, mediaType);
        assert.equal(result.name, `picture.${format === "jpeg" ? "jpg" : format}`);
        assert.deepEqual([metadata.format, metadata.width, metadata.height], [format, 2, 3]);
        if (format === "png" || format === "webp") assert.equal(metadata.hasAlpha, true);
    }

    const rotated = await sharp(raster).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const oriented = await read(await prepareCirclePicture(fixture(rotated, "image/jpeg")));
    assert.deepEqual([oriented.width, oriented.height, oriented.orientation], [3, 2, undefined]);

    for (const format of ["gif", "webp"] as const) {
        const input = fixture(await animated(format, 2), `image/${format}`);
        const output = await read(await prepareCirclePicture(input));
        assert.deepEqual([output.pages, output.delay, output.loop, output.hasAlpha], [2, [60, 150], 2, true]);
    }

    // This JPEG fixture is small enough for Sharp to complete decoding without EOI.
    const completeJpeg = await sharp({ create: { width: 32, height: 24, channels: 3, background: "white" } })
        .jpeg()
        .toBuffer();
    const completeGif = await animated("gif", 2);
    assert.equal((await read(await prepareCirclePicture(fixture(completeJpeg, "image/jpeg")))).format, "jpeg");
    for (const [bytes, type] of [
        [completeJpeg.subarray(0, -2), "image/jpeg"],
        [completeJpeg.subarray(0, -1), "image/jpeg"],
        [completeGif.subarray(0, -1), "image/gif"],
    ] as const) {
        await assert.rejects(prepareCirclePicture(fixture(bytes, type)), /end marker/, type);
    }

    const png = await sharp(raster).png().toBuffer();
    for (const removed of [12, 1]) {
        await assert.rejects(prepareCirclePicture(fixture(png.subarray(0, -removed), "image/png")), /end marker/);
    }
    await assert.rejects(prepareCirclePicture(fixture(png, "image/jpeg")), /does not match/);
    await assert.rejects(prepareCirclePicture(fixture(png.subarray(0, 40), "image/png")), /decoded safely/);
    await assert.rejects(
        prepareCirclePicture(fixture(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/svg+xml")),
        /Select a JPEG/,
    );
    await assert.rejects(prepareCirclePicture(fixture(Buffer.from("<p>fixture</p>"), "image/png")), /does not match/);
    await assert.rejects(prepareCirclePicture(fixture(Buffer.alloc(10 * 1024 * 1024 + 1), "image/png")), /10 MiB/);
    await assert.rejects(prepareCirclePicture(fixture(await animated("gif", 121), "image/gif")), /animation limits/);

    const largeAnimation = await sharp({
        create: { width: 4_096, height: 8_400, pageHeight: 2_800, channels: 3, background: "black" },
    })
        .gif({ keepDuplicateFrames: true, effort: 1 })
        .toBuffer();
    const animationMetadata = await sharp(largeAnimation).metadata();
    assert.deepEqual([animationMetadata.width, animationMetadata.height, animationMetadata.pages], [4_096, 2_800, 3]);
    await assert.rejects(prepareCirclePicture(fixture(largeAnimation, "image/gif")), /animation limits/);

    // A valid PNG with extra unrelated bytes is rewritten to contain only the raster.
    const marker = Buffer.from("fixture-trailing-metadata");
    const clean = await prepareCirclePicture(fixture(Buffer.concat([png, marker]), "image/png"));
    assert.equal(Buffer.from(await clean.arrayBuffer()).includes(marker), false);
    console.log("circle picture validation tests passed");
}

void main();
