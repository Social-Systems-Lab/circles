export const REPOSITORY_MAX_FILE_BYTES = 25 * 1024 * 1024;

export const repositoryOfficeTypes = {
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;

const fileTypes = {
    ...repositoryOfficeTypes,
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
    ...Object.values(repositoryOfficeTypes),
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

export const REPOSITORY_FILE_ACCEPT = Object.keys(fileTypes)
    .map((extension) => "." + extension)
    .join(",");
export const REPOSITORY_MAX_BATCH_FILES = 5;

export function getRepositoryDefaultTitle(filename: string): string {
    return (
        filename
            .replace(/\.[^.]+$/, "")
            .trim()
            .slice(0, 200) || filename.slice(0, 200)
    );
}
