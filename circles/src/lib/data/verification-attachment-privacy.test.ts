import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
    canReadVerificationAttachment,
    getVerificationAttachmentAccess,
    serializeVerificationAttachment,
    verificationAttachmentUrl,
} from "@/lib/data/verification-attachment-access";
import { isLegacyVerificationObject, VERIFICATION_STORAGE_SCHEME } from "@/lib/data/storage";

const request = { userDid: "did:owner" };

assert.equal(
    getVerificationAttachmentAccess(undefined, false, request),
    "not_found",
    "anonymous verification attachment retrieval fails neutrally",
);
assert.equal(
    canReadVerificationAttachment("did:stranger", false, request),
    false,
    "an unrelated authenticated user cannot read verification evidence",
);
assert.equal(
    canReadVerificationAttachment("did:owner", false, request),
    true,
    "the verification subject can read their evidence",
);
assert.equal(
    canReadVerificationAttachment("did:reviewer", true, request),
    true,
    "an authorized admin reviewer can read verification evidence",
);
assert.equal(
    verificationAttachmentUrl("message-id", 2),
    "/verification-attachments/message-id/2",
    "browser DTOs expose only the authorized application route",
);

assert.equal(isLegacyVerificationObject("owner/verification-attachment123.pdf"), true);
assert.equal(isLegacyVerificationObject("owner/profile-picture123.jpg"), false, "ordinary public media remains public");

const root = process.cwd();
const attachmentRoute = fs.readFileSync(
    path.join(root, "src/app/verification-attachments/[messageId]/[attachmentIndex]/route.ts"),
    "utf8",
);
const storageRoute = fs.readFileSync(path.join(root, "src/app/storage/[...path]/route.ts"), "utf8");
const uploadsRoute = fs.readFileSync(path.join(root, "src/app/uploads/[...path]/route.ts"), "utf8");

assert.match(attachmentRoute, /if \(!viewerDid\).*404/, "anonymous attachment requests fail neutrally");
assert.match(attachmentRoute, /getVerificationAttachmentAccess/, "the download route authorizes before streaming");
for (const route of [storageRoute, uploadsRoute])
    assert.match(route, /servePublicMedia as GET, servePublicMedia as HEAD/);
const delivery = fs.readFileSync(path.join(root, "src/lib/data/public-media.ts"), "utf8");
assert.match(delivery, /isLegacyVerificationObject\(objectName\)/);
assert.match(delivery, /getStoredObjectAccess\(objectName\)/);
assert.equal(VERIFICATION_STORAGE_SCHEME, "verification-private://");
assert.deepEqual(
    serializeVerificationAttachment(
        {
            url: "verification-private://request/message/private.pdf",
            fileName: "private.pdf",
            originalName: "evidence.pdf",
        },
        "message-id",
        0,
    ),
    { url: "/verification-attachments/message-id/0", originalName: "evidence.pdf" },
);

for (const moduleName of ["storage", "private-media", "bucket-privacy", "public-media"]) {
    const source = fs.readFileSync(path.join(root, "src/lib/data", moduleName + ".ts"), "utf8");
    assert.doesNotMatch(source, /\.(makeBucket|setBucketPolicy|putBucketPolicy|deleteBucketPolicy)\s*\(/, moduleName);
}

for (const config of ["nginx/nginx.conf", "nginx/nginx.staging.conf", "nginx.conf.template", "nginx.conf.local"]) {
    const source = fs.readFileSync(path.join(root, config), "utf8");
    assert.doesNotMatch(source, /proxy_pass\s+[^;]*(?:minio|:9000|\/circles\/)/i, config);
    const locations = source.split("location /storage/ {").slice(1);
    assert.ok(locations.length, config);
    for (const location of locations) {
        assert.match(
            location.split(/\n\s*}\s*\n/)[0],
            /proxy_pass http:\/\/(?:\$circles_upstream|host\.docker\.internal:3000|\$\{CIRCLES_HOST\}:\$\{CIRCLES_PORT\});/,
            config,
        );
    }
}

console.log("verification attachment privacy tests passed");
