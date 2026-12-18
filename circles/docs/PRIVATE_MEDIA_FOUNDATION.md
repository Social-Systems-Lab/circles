# Media buckets and verification evidence

NGINX passes `/storage/` to the application, including internal image optimizer fetches. Both `/storage/` and `/uploads/` serve only `circles`. They check the same circle lifecycle rules and return a neutral 404 before object access on an invalid bucket mapping, a blocked circle or a legacy verification filename. See [public streaming and compatibility](IMAGE_STORAGE.md#public-streaming-and-compatibility). Existing direct MinIO policies and previously cached responses are outside this check. Keep the MinIO API off public networks and review anonymous access separately.

| Role | Setting | Default |
| --- | --- | --- |
| Public delivery | `MINIO_BUCKET` | `circles` |
| Private media | `MINIO_PRIVATE_BUCKET` | `circles-private` |
| Verification evidence | `MINIO_VERIFICATION_BUCKET` | `circles-verification` |

Use three distinct names. Leave `MINIO_BUCKET` unset or set it to exactly `circles`. Any other value, including an empty string, blocks storage access and operator tools. Public uploads, reads, deletes and legacy verification migration all use `circles`. No objects are moved or renamed. If an installation used a different public bucket, stop and inventory both buckets before changing the setting. Objects stored only under a previous override will remain there. Never reassign a sensitive bucket to public use.

## Fresh installation

Run the following commands from the application directory containing `bun.lock`, with Bun dependencies installed and MinIO ready. Use the intended store's loopback listener or an authenticated tunnel. The provisioning command only connects to `127.0.0.1` over HTTP. Supply `MINIO_OPERATOR_ACCESS_KEY` and `MINIO_OPERATOR_SECRET_KEY` to the operator process through a protected shell or secret manager. Keep them out of the app environment and source control. Use the same bucket settings as the application. The example uses local port 9000.

Check the target and names first. The default mode only reads. Missing buckets produce a nonzero exit.

```bash
MINIO_HOST=127.0.0.1 MINIO_PORT=9000 bun scripts/provision-storage.ts
```

Only on a confirmed fresh installation, create missing buckets with an operator authorized for bucket lookup, policy reads and creation.

```bash
MINIO_HOST=127.0.0.1 MINIO_PORT=9000 bun scripts/provision-storage.ts --apply
```

The command checks existing sensitive buckets before creation. It leaves existing objects and policies intact, creates missing buckets without anonymous grants and checks each new bucket. A failure can leave some buckets created. Investigate it and repeat the read-only check. Public URLs work through the app using signed storage reads. No public MinIO grant is required. Confirm that a synthetic public upload is readable through both public routes, then confirm that a verification upload is available only through its authorized attachment route. Check direct anonymous object access separately.

## Recovery

Restore the complete MinIO data and metadata, including IAM and policies, with the original bucket mapping. Keep ingress closed. On the isolated recovery host, run the same read-only check using the restored listener port. For the [backup recovery procedure](KAMOONI_BACKUP.md) use the following command.

```bash
MINIO_HOST=127.0.0.1 MINIO_PORT=19000 bun scripts/provision-storage.ts
```

Stop on missing buckets, configuration collisions, unrecognized policies or access errors. Do not use `--apply` to replace missing backup data with empty buckets. Compare object counts, representative bytes, permissions and existing policy statements against recovery records. Confirm that known private and verification keys cannot be fetched anonymously from MinIO or through either public route, and that authorized retrieval succeeds. Verify the active NGINX configuration routes to the application and check image caches before reopening ingress.

## What the checks establish

Private media stores internal keys and ownership metadata in MongoDB. The `/private-media/<mediaId>` route checks the signed session, circle lifecycle and current membership. Its upload check rejects anonymous object-read grants recognized by the private-media policy matcher.

Verification uploads and private downloads check bucket existence and read the policy each time. Only explicit `NoSuchBucketPolicy` or `NoSuchPolicy` responses, or a supported nonempty policy containing exclusively `Deny` statements, pass. Any `Allow` fails, including a named grant or one paired with a deny. Malformed JSON, unsupported shapes, missing buckets and permission failures stop access. The operator check applies this same conservative policy format to both sensitive buckets.

This is a structural check for the absence of bucket-policy grants. It does not prove that a deny covers the requested key, principal or operation, evaluate its conditions, validate every IAM expression, or inspect identity policies, ACLs, other access paths or future policy changes. A deny can still prevent a valid object operation. Test effective access with the intended identities.

The only additional verification permission is `s3:GetBucketPolicy` on the bucket ARN (default `arn:aws:s3:::circles-verification`) alongside existing bucket lookup and object permissions. The application requires no `s3:CreateBucket`, `s3:PutBucketPolicy` or `s3:DeleteBucketPolicy`. Check the actual credentials separately.

## Legacy migration

Only the separately invoked operator migration may need `s3:PutBucketPolicy` on the public bucket. It extends an existing readable public policy for historical verification objects. A new installation without legacy evidence needs no migration. Save the prior policy and prevent concurrent policy edits during migration. The migration reads the installed policy back and checks the existing statements and policy metadata before copying evidence or updating MongoDB. The single added statement must deny exactly `s3:GetObject` for the wildcard principal on `arn:aws:s3:::circles/*/verification-attachment*`. The check accepts MinIO’s equivalent principal and scalar encodings. Extra actions, resources, principals or conditions fail verification. On a failed check, stop and inspect the installed policy. The write may already have taken effect. There is no automatic rollback.
