const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_EDGE = 4_096;
const MAX_FRAMES = 120;
const MAX_DECODED_PIXELS = 32 * 1024 * 1024;

const pictureFormats = {
    jpeg: { type: "image/jpeg", extension: "jpg" },
    png: { type: "image/png", extension: "png" },
    webp: { type: "image/webp", extension: "webp" },
    gif: { type: "image/gif", extension: "gif" },
} as const;

type PictureFormat = keyof typeof pictureFormats;

const PNG_IEND = Buffer.from("0000000049454e44ae426082", "hex");
const missingEndMarker = "The image could not be decoded safely. Its end marker is missing or invalid.";

function detectPictureFormat(bytes: Buffer): PictureFormat | undefined {
    if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpeg";
    if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
    if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
    const gifHeader = bytes.toString("latin1", 0, 6);
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") return "gif";
}

function assertPngEndMarker(bytes: Buffer): void {
    // Walk the chunk boundaries so bytes inside a chunk cannot stand in for IEND.
    for (let offset = 8; offset + 12 <= bytes.length; ) {
        const end = offset + 12 + bytes.readUInt32BE(offset);
        if (end > bytes.length) break;

        const chunk = bytes.toString("latin1", offset + 4, offset + 8);
        if (chunk === "acTL") {
            throw new Error("Animated PNG is unsupported. Select a GIF or WebP for an animated picture.");
        }
        if (chunk === "IEND") {
            if (bytes.subarray(offset, end).equals(PNG_IEND)) return;
            break;
        }
        offset = end;
    }
    throw new Error(missingEndMarker);
}

function assertPictureEndMarker(bytes: Buffer, format: PictureFormat): void {
    // Sharp can successfully decode the raster even when the enclosing image is truncated.
    if (format === "jpeg" && (bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)) {
        throw new Error(missingEndMarker);
    }
    if (format === "gif" && (bytes.at(-2) !== 0x00 || bytes.at(-1) !== 0x3b)) {
        throw new Error(missingEndMarker);
    }
    if (format === "png") assertPngEndMarker(bytes);
}

export async function prepareCirclePicture(file: File): Promise<File> {
    if (!file.size || file.size > MAX_UPLOAD_BYTES) throw new Error("Select an image file up to 10 MiB.");
    if (!Object.values(pictureFormats).some(({ type }) => file.type === type)) {
        throw new Error("Select a JPEG, PNG, WebP, or GIF image.");
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    // Gate the decoder on the raster signature, even when the client claims a supported MIME type.
    const format = detectPictureFormat(bytes);
    if (!format || pictureFormats[format].type !== file.type) {
        throw new Error("The image content does not match the submitted image type.");
    }
    assertPictureEndMarker(bytes, format);

    const { default: sharp } = await import("sharp");
    const decodeOptions = { failOn: "warning", limitInputPixels: MAX_DECODED_PIXELS, limitInputChannels: 4 } as const;
    const metadata = await sharp(bytes, decodeOptions)
        .metadata()
        .catch(() => {
            throw new Error("The image could not be decoded safely.");
        });
    if (metadata.format !== format) throw new Error("The image content does not match the submitted image type.");

    const frames = metadata.pages ?? 1;
    const frameHeight = metadata.pageHeight ?? metadata.height;
    if (
        metadata.width < 1 ||
        frameHeight < 1 ||
        metadata.width > MAX_EDGE ||
        frameHeight > MAX_EDGE ||
        frames < 1 ||
        frames > MAX_FRAMES ||
        metadata.width * frameHeight * frames > MAX_DECODED_PIXELS
    ) {
        throw new Error("The image exceeds the allowed dimensions or animation limits.");
    }
    if (frames > 1 && metadata.orientation && metadata.orientation !== 1) {
        throw new Error("Animated images with EXIF rotation are unsupported.");
    }

    // Re-encoding strips metadata and trailing data. Keep all supported animation frames and timing.
    const image = sharp(bytes, { ...decodeOptions, animated: frames > 1 }).timeout({ seconds: 5 });
    if (frames === 1) image.autoOrient();
    const animation = { delay: metadata.delay, loop: metadata.loop };
    switch (format) {
        case "jpeg":
            image.jpeg({ quality: 95, chromaSubsampling: "4:4:4" });
            break;
        case "png":
            if (metadata.bitsPerSample === 16) image.toColourspace("rgb16");
            image.png();
            break;
        case "webp":
            image.webp({ ...animation, lossless: true, effort: 3 });
            break;
        case "gif":
            image.gif({ ...animation, keepDuplicateFrames: true, interPaletteMaxError: 0, effort: 3 });
            break;
    }

    const output = await image.toBuffer().catch(() => {
        throw new Error("The image could not be decoded safely.");
    });
    if (!output.length || output.length > MAX_OUTPUT_BYTES) throw new Error("The processed image exceeds 16 MiB.");

    const { extension, type } = pictureFormats[format];
    return new File([new Uint8Array(output)], `picture.${extension}`, { type });
}
