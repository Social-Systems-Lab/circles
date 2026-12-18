# Image Storage & Thumbnails (Kamooni / Circles)

This document explains how images and thumbnails work in production.

## High-level architecture

- Images are stored in **MinIO** (S3-compatible object storage)
- Public access is via:

  https://<DOMAIN>/storage/<circle-or-user-id>/<filename>

- NGINX forwards `/storage/*` to the application. The application validates the bucket mapping before reading from MinIO. See [provisioning, recovery and privacy limits](PRIVATE_MEDIA_FOUNDATION.md).
- The frontend uses **Next.js `<Image />`** for rendering

## Public streaming and compatibility

Both `/storage/` and `/uploads/` use the same GET and HEAD handler. It checks the fixed `circles` bucket mapping, legacy verification filename block and circle lifecycle before reading object metadata or evaluating conditions. Suspended and removed circles are blocked. Active and paused circles keep public access. The existing owner lookup treats user media, missing owners and non-ObjectId prefixes as public. This check does not establish circle membership.

- The handler inspects up to 12 signature bytes and replays the original chunks as the client reads. Only matching JPEG, PNG, GIF and WebP names and signatures qualify for inline display. Other content is an octet-stream attachment. Responses retain sandboxing, `nosniff` and `no-store`. A matching signature is not full image validation.
- GET supports one byte range, including open-ended and suffix forms. Malformed, multiple or unsatisfiable ranges return 416. A valid range returns 206 with `Content-Range`. Nonzero offsets and ranges too short to verify the signature are downloads. HEAD ignores Range and reads at most 12 bytes for a raster candidate.
- ETag and Last-Modified support conditional requests. Preconditions run before ranges. If-Range requires the exact strong ETag or matching Last-Modified string, otherwise the server returns the full representation. Next.js 15.5.29 strips route-supplied Content-Length on the wire, including HEAD. Use Content-Range for range totals. Clients may see chunked transfers.
- Cancellation destroys an open storage stream. The MinIO SDK may finish a pending metadata or open request before cancellation takes effect. A changed ETag, unexpected storage range or early read failure stops delivery. A later failure interrupts the stream after headers have been sent. Clients should retry incomplete downloads.
- The application streams original files. The separate Next.js image optimizer can buffer, resize and cache derivatives. Existing proxy and optimizer caches require separate review when access changes.

## Upload flow

1. User uploads an image
2. Backend stores the file in MinIO
3. The **absolute URL** is written to MongoDB at upload time

⚠️ **Important:**  
The URL is generated using `CIRCLES_URL`.

If `CIRCLES_URL` is wrong (e.g. `http://127.0.0.1`), broken URLs will be permanently stored in MongoDB.

## Thumbnails & Next.js image optimization

- Next.js image optimization uses **Sharp**
- We use `output: "standalone"` in production
- Because of that:
  - Sharp **must be installed in the runtime image**
  - Native deps (e.g. `libvips`) must be present

This is handled in the `Dockerfile`.

If Sharp is missing:
- `_next/image` still responds
- Thumbnails silently fail or return full-size images

## Known gotchas (read this)

### 1. Never store MongoDB expressions in fields

Do **not** write update expressions like this into documents:

```js
{
  url: { $replaceOne: { ... } }
}


