import type { Client as MinioClient } from "minio";
import { z } from "zod";

export const publicBucketName = "circles";
const defaultPrivate = "circles-private";
const defaultVerification = "circles-verification";
export const verificationBucketName = process.env.MINIO_VERIFICATION_BUCKET ?? defaultVerification;

// Public writes, reads, deletes and operator tools must use the same bucket.
// Never silently redirect an existing installation to another bucket.
export function getStorageBuckets() {
    const publicBucket = process.env.MINIO_BUCKET ?? publicBucketName;
    if (publicBucket !== publicBucketName) return null;
    const privateBucket = process.env.MINIO_PRIVATE_BUCKET ?? defaultPrivate;
    const verificationBucket = process.env.MINIO_VERIFICATION_BUCKET ?? defaultVerification;
    const names = [publicBucket, privateBucket, verificationBucket];
    if (
        names.some(
            (name) =>
                !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name) ||
                name.includes("..") ||
                /^\d+\.\d+\.\d+\.\d+$/.test(name),
        ) ||
        new Set(names).size !== names.length
    )
        return null;
    return { publicBucket, privateBucket, verificationBucket };
}

export function requireStorageBuckets() {
    const buckets = getStorageBuckets();
    if (!buckets)
        throw new Error("Public storage requires circles and separate buckets for private media and verification");
    return buckets;
}

// MinIO reports a private bucket without a policy using these specific errors.
// A missing bucket, denied access, or an unreadable response must propagate.
export async function readBucketPolicy(client: Pick<MinioClient, "getBucketPolicy">, bucket: string): Promise<unknown> {
    let raw: string;
    try {
        raw = await client.getBucketPolicy(bucket);
    } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code === "NoSuchBucketPolicy" || code === "NoSuchPolicy") return undefined;
        throw error;
    }
    return JSON.parse(raw);
}

// Verification evidence accepts no resource-based grants, even alongside a Deny.
// Let MinIO evaluate conditions. A conditional Deny cannot grant access.
const nonempty = z.string().trim().min(1);
const values = z.union([nonempty, z.array(nonempty).min(1)]);
const deny = z.strictObject({
    Sid: z.string().optional(),
    Effect: z.literal("Deny"),
    Principal: z.union([nonempty, z.strictObject({ AWS: values })]),
    Action: values,
    Resource: values,
    Condition: z.record(nonempty, z.record(nonempty, values)).optional(),
});
const denyOnlyPolicy = z.strictObject({
    Version: z.literal("2012-10-17"),
    Id: z.string().optional(),
    Statement: z.union([deny, z.array(deny).min(1)]),
});

export async function assertVerificationBucketPrivate(
    client: Pick<MinioClient, "bucketExists" | "getBucketPolicy">,
    bucket: string,
): Promise<void> {
    if (getStorageBuckets()?.verificationBucket !== bucket) {
        throw new Error("Verification storage requires a separate bucket");
    }
    if (!(await client.bucketExists(bucket))) throw new Error("Verification bucket is missing");
    assertDenyOnlyOrAbsent(await readBucketPolicy(client, bucket));
}

export function assertDenyOnlyOrAbsent(policy: unknown): void {
    if (policy !== undefined && !denyOnlyPolicy.safeParse(policy).success) {
        throw new Error("Expected no bucket policy or a supported deny-only format");
    }
}
