/**
 * Idempotently copies legacy verification evidence from the public bucket to the
 * private verification bucket and updates only the corresponding Mongo locator.
 *
 * Dry run (default): bun scripts/migrate-verification-attachments-private.ts
 * Apply:             bun scripts/migrate-verification-attachments-private.ts --apply
 */
import path from "path";
import { Client as MinioClient } from "minio";
import { MongoClient } from "mongodb";
import { assertVerificationBucketPrivate, requireStorageBuckets } from "../src/lib/data/bucket-privacy";
import { ensureVerifiedPrivateCopy, ensureLegacyVerificationDeny } from "./verification-attachment-migration-helpers";

const { publicBucket: PUBLIC_BUCKET, verificationBucket: PRIVATE_BUCKET } = requireStorageBuckets();
const PRIVATE_SCHEME = "verification-private://";
const apply = process.argv.includes("--apply");
const mongoUri =
    process.env.MONGODB_URI ||
    `mongodb://${process.env.MONGO_ROOT_USERNAME || "admin"}:${process.env.MONGO_ROOT_PASSWORD || "password"}@${process.env.MONGO_HOST || "127.0.0.1"}:${process.env.MONGO_PORT || "27017"}`;
const minio = new MinioClient({
    endPoint: process.env.MINIO_HOST || "127.0.0.1",
    port: Number(process.env.MINIO_PORT || "9000"),
    useSSL: false,
    accessKey: process.env.MINIO_ROOT_USERNAME || "minioadmin",
    secretKey: process.env.MINIO_ROOT_PASSWORD || "minioadmin",
});

const legacyObjectName = (url: string): string | null => {
    const marker = "/storage/";
    const index = url.indexOf(marker);
    const objectName = index >= 0 ? url.slice(index + marker.length) : "";
    return objectName.split("/").at(-1)?.startsWith("verification-attachment") ? objectName : null;
};

async function main() {
    const mongo = new MongoClient(mongoUri);
    await mongo.connect();
    try {
        const messages = await mongo
            .db("circles")
            .collection("verificationMessages")
            .find({ "attachments.0": { $exists: true } })
            .toArray();
        let legacyCount = 0;

        if (apply) {
            await assertVerificationBucketPrivate(minio, PRIVATE_BUCKET);

            await ensureLegacyVerificationDeny(minio, PUBLIC_BUCKET);
        }

        for (const message of messages) {
            for (const [index, attachment] of (message.attachments || []).entries()) {
                if (typeof attachment.url !== "string" || attachment.url.startsWith(PRIVATE_SCHEME)) continue;
                const sourceObject = legacyObjectName(attachment.url);
                if (!sourceObject)
                    throw new Error(`Unexpected verification locator in message ${message._id}: ${attachment.url}`);
                legacyCount++;
                const safeName = path.basename(sourceObject).replace(/[^a-zA-Z0-9._-]/g, "_");
                const destination = `${message.requestId}/${message._id}/legacy-${index}-${safeName}`;
                console.log(`[${apply ? "apply" : "dry-run"}] ${sourceObject} -> ${PRIVATE_BUCKET}/${destination}`);
                if (!apply) continue;

                await ensureVerifiedPrivateCopy({
                    client: minio,
                    publicBucket: PUBLIC_BUCKET,
                    privateBucket: PRIVATE_BUCKET,
                    sourceObject,
                    destinationObject: destination,
                });
                await mongo
                    .db("circles")
                    .collection("verificationMessages")
                    .updateOne(
                        { _id: message._id, [`attachments.${index}.url`]: attachment.url },
                        { $set: { [`attachments.${index}.url`]: `${PRIVATE_SCHEME}${destination}` } },
                    );
            }
        }
        console.log(`${apply ? "Migrated" : "Would migrate"} ${legacyCount} legacy verification attachment(s).`);
    } finally {
        await mongo.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
