import { ObjectId } from "mongodb";
import { z } from "zod";
import {
    getRepositoryFilenameType,
    REPOSITORY_MAX_FILE_BYTES,
    repositoryContentTypes,
} from "@/lib/data/repository-file-types";
import { didSchema } from "./models";

export const repositoryIdSchema = z.string().regex(/^[0-9a-f]{24}$/);
export const REPOSITORY_MEDIA_RESOURCE = "repository-document";

const actorDidSchema = didSchema.min(1);

export const repositoryDocumentSchema = z
    .object({
        _id: z.instanceof(ObjectId),
        circleId: repositoryIdSchema,
        originalFilename: z.string(),
        title: z.string().trim().min(1).max(200),
        description: z.string().max(4000).optional(),
        categoryId: repositoryIdSchema.optional(),
        mediaId: repositoryIdSchema,
        size: z.number().int().positive().max(REPOSITORY_MAX_FILE_BYTES),
        contentType: z.enum(repositoryContentTypes),
        uploadedByDid: actorDidSchema,
        createdAt: z.date(),
        updatedAt: z.date(),
        uploadFingerprint: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        lifecycle: z.discriminatedUnion("state", [
            z.object({ state: z.literal("active") }),
            z.object({
                state: z.literal("recycled"),
                recycledAt: z.date(),
                recycledByDid: actorDidSchema,
                purgeAfter: z.date().optional(),
                recycleId: repositoryIdSchema.optional(),
            }),
            z.object({
                state: z.literal("purging"),
                recycledAt: z.date(),
                recycledByDid: actorDidSchema,
                purgeAfter: z.date(),
                claimedAt: z.date(),
                claimId: repositoryIdSchema,
                object: z.object({ bucket: z.string(), objectKey: z.string() }).optional(),
                objectRemovedAt: z.date().optional(),
            }),
        ]),
    })
    .refine(({ originalFilename, contentType }) => getRepositoryFilenameType(originalFilename) === contentType, {
        path: ["originalFilename"],
        message: "Repository filename and content type must match.",
    });

export const repositoryCategorySchema = z.object({
    _id: z.instanceof(ObjectId),
    circleId: repositoryIdSchema,
    name: z.string().trim().min(1).max(100),
    createdAt: z.date(),
    updatedAt: z.date(),
    nameKey: z.string().optional(),
    deletedAt: z.date().nullable().optional(),
});

export type RepositoryDocument = z.infer<typeof repositoryDocumentSchema>;
export type RepositoryCategory = z.infer<typeof repositoryCategorySchema>;
