/** Operator only. Connect over loopback (use a private tunnel for remote storage). */
import { Client } from "minio";
import { assertDenyOnlyOrAbsent, readBucketPolicy, requireStorageBuckets } from "../src/lib/data/bucket-privacy";

async function main() {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length && args[0] !== "--apply"))
        throw new Error("Usage: bun scripts/provision-storage.ts [--apply]");
    const apply = args[0] === "--apply";
    const { publicBucket, privateBucket, verificationBucket } = requireStorageBuckets();
    const { MINIO_OPERATOR_ACCESS_KEY: accessKey, MINIO_OPERATOR_SECRET_KEY: secretKey } = process.env;
    const port = Number(process.env.MINIO_PORT);
    if (
        process.env.MINIO_HOST !== "127.0.0.1" ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        !accessKey ||
        !secretKey
    ) {
        throw new Error("Set MINIO_HOST=127.0.0.1, MINIO_PORT and both MINIO_OPERATOR credentials");
    }
    const client = new Client({ endPoint: "127.0.0.1", port, useSSL: false, accessKey, secretKey });
    const missing: string[] = [];
    for (const bucket of [publicBucket, privateBucket, verificationBucket]) {
        if (!(await client.bucketExists(bucket))) {
            missing.push(bucket);
            console.log("Missing", bucket);
        } else {
            if (bucket === privateBucket || bucket === verificationBucket) {
                assertDenyOnlyOrAbsent(await readBucketPolicy(client, bucket));
            }
            console.log("Present", bucket);
        }
    }
    if (missing.length && !apply)
        throw new Error("Buckets missing. Review the target before using --apply for a fresh installation.");
    for (const bucket of missing) {
        await client.makeBucket(bucket);
        if (!(await client.bucketExists(bucket))) throw new Error("Bucket creation could not be verified");
        assertDenyOnlyOrAbsent(await readBucketPolicy(client, bucket));
        console.log("Created", bucket);
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Storage provisioning failed");
    process.exitCode = 1;
});
