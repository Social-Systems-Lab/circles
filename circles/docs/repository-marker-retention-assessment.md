# Repository marker retention assessment

## Measured footprint

I loaded each marker shape into a separate disposable MongoDB 7.0.25 collection on standalone WiredTiger with its default compression. Each collection held 100,000 synthetic rows and used the corresponding application indexes. Document IDs were distributed as random ObjectIds across 1,000 Circles. The data and index figures are allocated bytes divided by row count after a checkpoint. These are local measurements from marker-only collections, so use them as a starting point for planning rather than production capacity figures.

| Marker | BSON bytes | Allocated data bytes | Allocated index bytes | Total allocated bytes |
| --- | ---: | ---: | ---: | ---: |
| Rejected Repository document | 145 | 36.9 | 49.4 | 86.3 |
| Permanently purged Repository document | 151 | 35.9 | 48.5 | 84.5 |
| Retired private-media ID | 47 | 11.0 | 14.6 | 25.6 |
| Cancelled category creation | 71 | 10.9 | 10.1 | 21.0 |
| Deleted-Circle admission record, one tracked worker | 194 | 27.9 | 12.7 | 40.6 |

A retired upload normally leaves one document marker and one media marker, about 110–112 allocated bytes together in this fixture. Category cancellation creates an identifier marker only when cleanup fences a registered creation. A Circle deletion leaves one quota record to prevent delayed reservations. Real admission rows can retain allowance or purge-accounting fields and additional worker IDs.

## Growth estimates

These planning scenarios use 110–112 bytes per pair. They assume every new upload eventually yields a settled rejection or permanent purge and exclude category markers, Circle admission rows, replication, backups and allocator headroom. These are modeled retirements, rather than measured usage. This assessment used no live usage data.

| Uploads eventually retired | Estimated marker growth per month | Estimated growth per year |
| --- | ---: | ---: |
| 10,000 per month, illustrative pilot | 1.10–1.12 MB | 13.2–13.4 MB |
| 100,000 per month | 11.0–11.2 MB | 132–134 MB |
| 1 million per month, high-volume scenario | 110–112 MB | 1.32–1.34 GB |

Active and recycled documents remain ordinary records. Delaying purge shifts when the marker appears. Repeated small upload-and-purge cycles can accumulate identifiers while charged storage returns to zero.

## Existing constraints

The checked-in upload route admits one concurrent upload per Node worker. A Circle may hold up to 256 pending uploads, with a default 100 MiB allowance and a 25 MiB ceiling per file. These controls constrain concurrent work and bytes in use. They provide no cumulative upload count or marker-production budget. The checked-in proxy configuration provides no Repository-specific request-rate limit. Limits outside the repository were not inspected. Scheduled purge is batched, while authorized manual purge and rejected-upload cleanup can retire identifiers independently of that batch.

## Monitoring and an admission budget

- Count settled document markers by `lifecycle.state` (`rejected` and `purged`) separately from rows with `quotaPendingBytes`. Count private-media rows with `repositoryMediaRetired: true` and category rows with `repositoryCategoryCancelled: true`. Track quota rows with `circleDeletion` separately, since that field covers both pending and completed Circle deletions.
- Sample collection `storageSize` and `totalIndexSize`, volume free space and backup size. Record daily marker deltas and trend them over a rolling month. Schedule exact counts off-peak at larger volumes and publish aggregate metrics only.
- A conservative ceiling can be enforced at **new upload reservation**. Budget for both existing markers and the future markers from already admitted uploads and active or recycled files. Reserve headroom using measured total allocation from the target environment and stop only new reservations before that headroom is consumed. Use shared admission accounting for a hard limit across replicas. Existing request retries, recycle-bin operations, rejection cleanup and quota reconciliation must continue. Turning off the entire Repository or upload route is too broad for that purpose.
- The mandatory pilot cap and safeguards are listed below. Enforcement remains outside this correction round.

## Independent review decision and production gate

The 6E.14H reviewer accepted permanent marker retention for a limited, monitored production pilot once the remaining blockers are resolved. The approval is conditional on the following controls.

- Cap **new upload reservations at 10,000 per rolling 30 days across all replicas**. Alert at 8,000 reservations. Keep retries, purge and reconciliation available after new admission stops.
- Monitor marker counts by type, allocated database and index bytes, backup growth, Circle deletion latency and stuck worker claims **daily**.
- Alert below **25% free database disk space**. Stop new upload admissions at **20% free**, or sooner if disk growth is projected to reach 20% free within 30 days.
- Measure deletion preflight latency on representative mixed data in staging. Rehearse worker crashes, ambiguous database writes and operator recovery using the actual staging services. Drain older upload, deletion, authorization and maintenance workers before cutover.
- Reassess marker growth, operating headroom and recovery evidence before expanding pilot enrollment.

Implementation and verification of the shared reservation cap and the monitoring and disk-admission safeguards are mandatory **before production activation**, including the pilot. They remain outside this correction round. The existing concurrency and byte limits do not implement these production gates. The [Repository recovery runbook](REPOSITORY_RECOVERY.md) covers a guarded operator procedure for abandoned deletion claims.
