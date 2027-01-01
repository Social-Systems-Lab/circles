# Repository maintenance and recovery

The existing cron service calls the Repository maintenance endpoint every five minutes. The endpoint authenticates with the existing CRON_SECRET bearer header and runs only when the application receives REPOSITORY_MAINTENANCE_ENABLED=true. It starts disabled. The route returns aggregate counts and keeps identifiers, object paths and storage errors out of its response. A pending count means the work is eligible for review or retry, even when the batch itself completed.

The job examines up to ten purge records and three circles with interrupted uploads per run. Scheduled reconciliation considers reservations at least 15 minutes old, releasing up to ten pre-write holds and examining up to ten other attempts per circle. A failed purge or interrupted reconciliation is reconsidered after its retry delay. A deletion that already claimed a document can resume before the original deadline. The deadline applies to starting automatic deletion.

For production activation, including the pilot, implement and verify the [reservation cap and monitoring safeguards](repository-marker-retention-assessment.md#independent-review-decision-and-production-gate) first.

## Circle status

Scheduled purging completes previously recycled documents after retention in canonical circles, including paused, suspended, soft-removed or per-circle-disabled circles. It can also complete a previous permanent-delete claim. It does not require membership and does not list or deliver content. Missing circles and inconsistent ownership are held for operator review. Users retain the existing lifecycle and access restrictions. Administrator-triggered deletion and upload reconciliation require current Repository write permission and canonical administrator access.

The maintenance flag is independent of the user-facing Repository backend flag. Scheduled uploads can finish proven discards and clean expired pre-write holds for canonical circles. Publishing or repairing missing links still requires the original uploader's current upload permission. A permission change or disabled user-facing Repository leaves those objects pending.

## Interrupted uploads

A pre-write hold can expire because no PUT was started. For a writing reservation, an object at the exact recorded private bucket and key with matching size and upload SHA-256 metadata can resume publication. A missing object, mismatch or failed storage check leaves the reservation charged. One PUT may still complete after a negative check. The application never retries an indeterminate PUT or deletes its key based on elapsed time alone.

For unresolved cases, an authorized operator should record the circle and attempt privately, preserve the reservation, and compare the catalog, media and ledger with a read-only lookup of the exact object. If storage evidence confirms the expected object, re-run the authorized reconciliation after confirming the original uploader is eligible. If it is absent or differs, examine the write outcome, storage audit evidence and every retry source in the approved environment. A negative lookup alone is insufficient. Escalate to the storage owner if the original write cannot be conclusively fenced or the object identity cannot be established. Keep the charge and preserve evidence while the outcome is uncertain. If the writer is conclusively fenced and the exact key is verified absent, hand the documented attempt to the storage owner for separately reviewed, attempt-scoped accounting repair. The evidence should include the unchanged attempt ID and phase, absence of document and media links, the expected charge, and a recovery point. There is no force-release action. Versioned or suspended-versioning buckets require a separate, approved recovery review before cleanup can complete.

## Backup and restore

Follow the existing [Kamooni backup and restore procedure](KAMOONI_BACKUP.md) in an isolated recovery environment. Restore the MongoDB repositoryDocuments, repositoryCategories, repositoryQuotas and privateMedia collections with the private MinIO bucket from the same recovery point. Preserve object keys and object metadata. Keep both Repository flags disabled during restoration and comparison. Pulling MongoDB and MinIO from different times can leave records without objects or objects with stale quota reservations.

Before exposing the restored Repository, verify each active, recycled and purge-claimed document's circle, media identity, private bucket and exact key. Compare each object's size and its checksum where independently available. Compare active and recycled bytes, pending-upload charges, and unfinished purge receipts with chargedBytes. A missing object or inconsistent ledger should be resolved privately before enabling the affected content. Keep unfinished reservations charged, and preserve purge receipts and scrubbed IDs. An unexpected object should be investigated by its exact key. Avoid deleting shared prefixes or adjusting ledger totals from an object inventory alone.

Compare the restore point with newer authoritative deletion records. A completed purge leaves a scrubbed document ID, circle ID, claim ID and purge timestamp. Use newer tombstones or equivalent verified deletion evidence to identify historically deleted files and keep them unavailable until the exact restored object, metadata and quota state are reconciled. An older backup alone cannot tell whether an active document was deleted later. If newer authoritative deletion evidence is unavailable, hold affected data offline until the owner approves how to handle that uncertainty.

## Abandoned Circle deletion claims

Use this manual procedure only when the Circle still exists and an authorized operator can demonstrate that all earlier deletion workers have stopped. An expired retry timestamp or a full worker list does not establish that a worker has stopped. The application's **Resume Repository uploads** action remains limited to claims with no tracked destructive workers. Old claims without tracking and uncertain MongoDB outcomes stay closed in the application.

1. Coordinate an approved recovery window and prevent new Circle deletion commands for the target. Drain and verify termination of every earlier application replica, worker, job or script that could still execute the deletion. Prevent supervisors from restarting older code. Verify that issued MongoDB and vector-store operations have completed, been cancelled conclusively or otherwise cannot still execute. Use the primary's operation inventory and service-side evidence. A stopped client, a missing log entry or a timeout alone is insufficient evidence about an already-issued operation.
2. Take the approved recovery point. On a stable primary, use majority reads to confirm the exact Circle ObjectId and that its canonical row still exists after the drain. Inspect the repositoryQuotas row for the same ID as a lowercase string. Capture the complete circleDeletion subdocument as Extended JSON, including the token, retry timestamp and any worker list or legacy fields. Inspect the ledger for an upload reservation, charged bytes, a category write or an unsettled purge receipt. If the Circle is missing, the ledger contains obligations or a destructive outcome is unresolved, leave the claim in place and escalate. Vector repair, general Circle deletion cleanup and storage accounting have separate recovery procedures.
3. While the drain is still in effect, run the following one-shot helper in the approved database shell. Supply the confirmed Circle ObjectId and the exact inspected subdocument with EJSON.parse. Set the last argument to true only after recording the drain and outcome evidence. The compare-and-clear touches only that one claim and guards against changing an occupied ledger.

~~~javascript
async function clearStoppedRepositoryDeletion(database, circleObjectId, inspectedClaim, confirmedDrain) {
    if (confirmedDrain !== true || typeof inspectedClaim?.token !== "string" || !inspectedClaim.token) {
        throw new Error("A verified worker drain and the exact inspected claim are required.");
    }
    const circle = await database.getCollection("circles").findOne({ _id: circleObjectId });
    if (!circle) throw new Error("The canonical Circle is missing. Leave the claim in place.");

    const result = await database.getCollection("repositoryQuotas").updateOne(
        {
            _id: circleObjectId.toHexString(),
            circleDeletion: { $eq: inspectedClaim },
            $expr: { $eq: ["$chargedBytes", 0] },
            uploads: { $size: 0 },
            "categoryCreations.0": { $exists: false },
            $or: [{ purgeReceipt: { $exists: false } }, { "purgeReceipt.released": true }],
        },
        { $unset: { circleDeletion: "" } },
        { writeConcern: { w: "majority", j: true, wtimeout: 5000 } },
    );
    if (!result.acknowledged || result.modifiedCount !== 1) {
        throw new Error("The inspected claim was not cleared. Keep workers stopped and inspect again.");
    }
    return result.modifiedCount;
}
~~~

The following shell commands capture the exact claim. Compare both results with the approved target and recovery evidence before calling the helper. The example ObjectId is a placeholder.

~~~javascript
const targetCircle = ObjectId("0123456789abcdef01234567");
const circleCheck = db.runCommand({
    find: "circles", filter: { _id: targetCircle }, projection: { _id: 1, handle: 1 },
    limit: 1, readConcern: { level: "majority" },
});
const ledgerCheck = db.runCommand({
    find: "repositoryQuotas", filter: { _id: targetCircle.toHexString() },
    limit: 1, readConcern: { level: "majority" },
});
if (circleCheck.ok !== 1 || ledgerCheck.ok !== 1 || !circleCheck.cursor.firstBatch[0]) {
    throw new Error("The canonical Circle could not be verified.");
}
const inspectedLedger = ledgerCheck.cursor.firstBatch[0];
if (!inspectedLedger?.circleDeletion) throw new Error("No deletion claim to inspect.");
print(EJSON.stringify({ circle: circleCheck.cursor.firstBatch[0], ledger: inspectedLedger }));
~~~

Once the required evidence has been reviewed, run `await clearStoppedRepositoryDeletion(db, targetCircle, inspectedLedger.circleDeletion, true)`.

4. Verify with majority reads on the primary that the same Circle still exists, the expected claim is absent and the rest of the ledger is intact before re-enabling admissions. If the helper times out or loses its acknowledgment, keep workers stopped and resolve the operation outcome using majority reads on the primary after in-flight writes settle. If replication or primary identity is uncertain, keep workers stopped. If the same claim is still present and the evidence remains valid, repeat only the exact guarded write. If the claim changed or the Circle is gone, stop for review. Leave any replacement token or deleted Circle untouched. Record the evidence and result in the incident record.

A successful clear invalidates the captured token and releases any exhausted tracking slots. A paused preflight cannot enter destructive work with that token. A worker that already entered can issue destructive operations without another token check, which is why verified worker termination and database inspection are prerequisites. The automatic and web-action paths keep uncertain claims closed when the tracking cap is reached.
