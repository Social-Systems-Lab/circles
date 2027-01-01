import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { ObjectId } from "mongodb";
import { createPrivateMediaGetHandler } from "@/app/private-media/[mediaId]/handler";
import type { Circle, Member, PrivateMedia } from "@/models/models";
import {
    REPOSITORY_MEDIA_RESOURCE,
    repositoryCategorySchema,
    repositoryDocumentSchema,
    type RepositoryCategory,
    type RepositoryDocument,
} from "@/models/repository";
import {
    defaultCircleModules,
    defaultProjectModules,
    defaultUserModules,
    hiddenPublicModuleHandles,
    getDefaultAccessRules,
    modules,
} from "./constants";
import { saveCircleOwnedFile } from "./circle-media-storage";
import {
    deleteCirclePrivateFileWithDependencies,
    getPrivateMediaResponseHeaders,
    savePrivateFileWithDependencies,
} from "./private-media";
import { canAccessRepository, canReadRepositoryMedia, getRepositoryAccess } from "./repository-access";

const id = new ObjectId();
const circleId = id.toHexString();
const documentId = new ObjectId();
const mediaId = new ObjectId();
const otherId = new ObjectId().toHexString();
const date = new Date("2026-12-11T00:00:00Z");
const viewer = "did:viewer";

const circle: Circle = { _id: id, circleType: "circle", visibility: "public", enabledModules: ["repository"] };
const member: Member = { circleId, userDid: viewer, userGroups: ["members"] };
const document: RepositoryDocument = {
    _id: documentId,
    circleId,
    originalFilename: "O'Reilly.txt",
    title: "Example",
    mediaId: mediaId.toHexString(),
    contentType: "text/plain",
    size: 7,
    uploadedByDid: "did:uploader",
    createdAt: date,
    updatedAt: date,
    lifecycle: { state: "active" },
};
const recycled: RepositoryDocument = {
    ...document,
    lifecycle: { state: "recycled", recycledAt: date, recycledByDid: "did:admin" },
};
const category: RepositoryCategory = {
    _id: new ObjectId(),
    circleId,
    name: "Reference",
    createdAt: date,
    updatedAt: date,
};
const repositoryMedia: PrivateMedia = {
    _id: mediaId,
    storageClass: "private",
    bucket: "circles-private",
    objectKey:
        "circle/" + circleId + "/repository/" + documentId.toHexString() + "/123e4567-e89b-42d3-a456-426614174000.txt",
    ownerType: "circle",
    circleId,
    resourceType: REPOSITORY_MEDIA_RESOURCE,
    resourceId: documentId.toHexString(),
    originalName: document.originalFilename,
    contentType: document.contentType,
    size: document.size,
    uploadedByDid: document.uploadedByDid,
    createdAt: date,
};

const access = (target: Circle | null, membership: Member | null) => ({
    findCircle: async () => target,
    findMember: async () => membership,
});
const read = { action: "read", document } as const;

test("Repository registration stays hidden and opt-in", () => {
    assert.ok(modules.some((entry) => entry.handle === "repository"));
    assert.ok(hiddenPublicModuleHandles.includes("repository"));
    assert.equal(getDefaultAccessRules(["repository"]).repository, undefined);
    for (const defaults of [defaultUserModules, defaultCircleModules, defaultProjectModules]) {
        assert.ok(!defaults.includes("repository"));
    }
});

test("the UI capabilities come from the same gated circle policy as Repository actions", async () => {
    const disabled = {
        ...access(circle, member),
        findCircle: async () => { throw new Error("the disabled gate must skip queries"); },
        isBackendEnabled: () => false,
    };
    assert.equal(await getRepositoryAccess(viewer, circleId, disabled), null);
    assert.equal(await getRepositoryAccess(viewer, circleId, access({ ...circle, enabledModules: [] }, member)), null);
    assert.equal(await getRepositoryAccess(viewer, circleId, access({ ...circle, visibility: "secret" }, null)), null);
    for (const [role, canReview, canManage, canRecycle] of [
        ["members", false, false, false],
        ["moderators", false, true, false],
        ["admins", true, true, true],
    ] as const) {
        assert.deepEqual(
            await getRepositoryAccess(viewer, circleId, access(circle, { ...member, userGroups: [role] })),
            { canReview, canUpload: canManage, canManage, canRecycle },
        );
    }
    assert.deepEqual(await getRepositoryAccess(viewer, circleId, access({
        ...circle, circleType: "user", did: viewer, moderationStatus: "paused",
    }, null)), { canReview: true, canUpload: false, canManage: false, canRecycle: false });
});

test("first explicit View grants preserve built-in and group-less legacy membership", async () => {
    const explicit: Circle = {
        ...circle,
        userGroups: [{ handle: "editors", name: "Editors", title: "Editor", description: "", accessLevel: 400 }],
        accessRules: { repository: { view: ["admins", "moderators", "members"] } },
    };
    for (const userGroups of [["members"], ["moderators"], ["admins"], [], undefined]) {
        const membership = { ...member, userGroups };
        assert.deepEqual(await getRepositoryAccess(viewer, circleId, access(explicit, membership)),
            await getRepositoryAccess(viewer, circleId, access(circle, membership)));
    }
    assert.equal(await getRepositoryAccess(viewer, circleId, access(explicit, null)), null);
    assert.equal(await getRepositoryAccess(viewer, circleId, access({
        ...explicit, accessRules: { repository: { view: ["admins", "moderators"] } },
    }, { ...member, userGroups: [] })), null);
});

test("retired, unknown and malformed assignments do not gain explicit Followers access", async () => {
    const explicit: Circle = {
        ...circle,
        retiredUserGroupHandles: ["retired"],
        userGroups: [{ handle: "retired", name: "Retired", title: "Retired", description: "", accessLevel: 400 }],
        accessRules: { repository: { view: ["members", "retired"], upload: ["members", "retired"] } },
    };
    for (const assigned of [["retired"], ["unknown"], ["everyone"], [""], [null], [17], "members", null]) {
        const membership = { ...member, userGroups: assigned as Member["userGroups"] };
        assert.equal(await getRepositoryAccess(viewer, circleId, access(explicit, membership)), null);
        assert.equal(await canAccessRepository(viewer, circleId, read, access(explicit, membership)), false);
    }
    assert.equal(await canAccessRepository(viewer, circleId, read, access(explicit, { ...member, userGroups: [] })), true);
    assert.equal(await canAccessRepository(viewer, circleId, { action: "upload" },
        access(explicit, { ...member, userGroups: [] })), false);
    assert.equal(await canAccessRepository(viewer, circleId, read,
        access(explicit, { ...member, userGroups: ["retired", "members"] })), true);
});

test("document and flat category schemas enforce identifiers and lifecycle fields", () => {
    assert.ok(repositoryDocumentSchema.safeParse(document).success);
    assert.ok(repositoryDocumentSchema.safeParse(recycled).success);
    assert.ok(repositoryCategorySchema.safeParse(category).success);
    for (const invalid of [
        { ...document, _id: documentId.toHexString() },
        { ...document, circleId: "handle" },
        { ...document, mediaId: "/storage/file.txt" },
        { ...document, categoryId: "../other" },
        { ...document, originalFilename: "../file.txt" },
        { ...document, contentType: "text/html" },
        { ...document, originalFilename: "example.pdf" },
        { ...document, size: 25 * 1024 * 1024 + 1 },
        { ...document, lifecycle: { state: "recycled" } },
        { ...document, lifecycle: { state: "purged" } },
    ]) {
        assert.equal(repositoryDocumentSchema.safeParse(invalid).success, false);
    }
    assert.equal(repositoryCategorySchema.safeParse({ ...category, name: "  " }).success, false);
    assert.equal(repositoryCategorySchema.parse({ ...category, parentId: otherId }).hasOwnProperty("parentId"), false);
});

test("reads require a signed-in current member or the canonical personal owner", async () => {
    assert.equal(await canAccessRepository(undefined, circleId, read, access(circle, member)), false);
    assert.equal(await canAccessRepository(viewer, circleId, read, access(circle, null)), false);

    // A pending request and a relationship edge provide no current Members row.
    const pendingOnly = { ...access(circle, null), pendingRequest: true, isFollowing: true };
    assert.equal(await canAccessRepository(viewer, circleId, read, pendingOnly), false);
    for (const circleType of ["circle", "project", "user"] as const) {
        assert.equal(
            await canAccessRepository(viewer, circleId, read, access({ ...circle, circleType }, member)),
            true,
        );
    }

    const profile = { ...circle, circleType: "user", did: viewer } satisfies Circle;
    assert.equal(await canAccessRepository(viewer, circleId, read, access(profile, null)), true);
    assert.equal(
        await canAccessRepository(viewer, circleId, { action: "recycle", document }, access(profile, null)),
        true,
    );
    assert.equal(await canAccessRepository("did:other", circleId, read, access(profile, null)), false);
    assert.equal(
        await canAccessRepository(viewer, circleId, read, access({ ...circle, createdBy: viewer }, null)),
        false,
    );
    assert.equal(
        await canAccessRepository(viewer, circleId, read, access(circle, { ...member, circleId: otherId })),
        false,
    );

    let currentMember: Member | null = member;
    const dependencies = { ...access(profile, null), findMember: async () => currentMember };
    const followerProfile = { ...profile, did: "did:profile-owner" };
    dependencies.findCircle = async () => followerProfile;
    assert.equal(await canAccessRepository(viewer, circleId, read, dependencies), true);
    currentMember = null;
    assert.equal(await canAccessRepository(viewer, circleId, read, dependencies), false);
});

test("moderators manage active documents and categories; only administrators recycle and restore", async () => {
    for (const group of ["members", "moderators", "admins"]) {
        const dependencies = access(circle, { ...member, userGroups: [group] });
        const manager = group !== "members";
        assert.equal(await canAccessRepository(viewer, circleId, { action: "upload" }, dependencies), manager);
        assert.equal(await canAccessRepository(viewer, circleId, { action: "edit", document }, dependencies), manager);
        assert.equal(await canAccessRepository(viewer, circleId, { action: "create-category" }, dependencies), manager);
        assert.equal(
            await canAccessRepository(viewer, circleId, { action: "edit-category", category }, dependencies),
            manager,
        );
        assert.equal(
            await canAccessRepository(viewer, circleId, { action: "delete-category", category }, dependencies),
            manager,
        );
        assert.equal(
            await canAccessRepository(viewer, circleId, { action: "recycle", document }, dependencies),
            group === "admins",
        );
        assert.equal(
            await canAccessRepository(viewer, circleId, { action: "restore", document: recycled }, dependencies),
            group === "admins",
        );
        assert.equal(
            await canAccessRepository(viewer, circleId, { action: "read", document: recycled }, dependencies),
            false,
        );
        assert.equal(
            await canAccessRepository(viewer, circleId, { action: "edit", document: recycled }, dependencies),
            false,
        );
        assert.equal(await canAccessRepository(viewer, circleId, { action: "restore", document }, dependencies), false);
    }
});

test("Repository rules grant view, upload and catalog management independently after membership", async () => {
    const customGroup = { handle: "editors", name: "Editors", title: "Editor", description: "", accessLevel: 400 };
    const target: Circle = { ...circle, userGroups: [customGroup] };
    const custom = { ...member, userGroups: ["editors"] };
    const operations = [read, { action: "upload" }, { action: "manage-catalog" }] as const;
    for (const [rules, expected] of [
        [{ view: ["editors"], upload: [], manage_catalog: [] }, [true, false, false]],
        [{ view: ["editors"], upload: ["editors"], manage_catalog: [] }, [true, true, false]],
        [{ view: ["editors"], upload: [], manage_catalog: ["editors"] }, [true, false, true]],
        [{ view: ["editors"], upload: ["editors"], manage_catalog: ["editors"] }, [true, true, true]],
        [{ view: [], upload: ["editors"], manage_catalog: ["editors"] }, [false, false, false]],
        [{ view: ["everyone"], upload: ["everyone"], manage_catalog: ["everyone"] }, [false, false, false]],
    ] as const) {
        target.accessRules = { repository: {
            view: [...rules.view], upload: [...rules.upload], manage_catalog: [...rules.manage_catalog],
        } };
        for (const [index, operation] of operations.entries()) {
            assert.equal(await canAccessRepository(viewer, circleId, operation, access(target, custom)), expected[index]);
            assert.equal(await canAccessRepository(viewer, circleId, operation, access(target, null)), false);
            assert.equal(await canAccessRepository(undefined, circleId, operation, access(target, custom)), false);
            assert.equal(await canAccessRepository(viewer, circleId, operation,
                access(target, { ...member, userGroups: ["admins"] })), true);
        }
        assert.equal(await canAccessRepository(viewer, circleId, { action: "manage-recycle-bin" }, access(target, custom)), false);
        assert.equal(await canAccessRepository(viewer, circleId, { action: "storage-usage" }, access(target, custom)), false);
    }

    assert.equal(await getRepositoryAccess(viewer, circleId, access({
        ...target,
        userGroups: [],
        accessRules: { repository: { view: ["editors"] } },
    }, custom)), null);
    delete target.accessRules;
    assert.deepEqual(await getRepositoryAccess(viewer, circleId, access(target, custom)), {
        canReview: false, canUpload: false, canManage: false, canRecycle: false,
    });
    assert.ok(await getRepositoryAccess(viewer, circleId, access(target, { ...member, userGroups: [] })));
    const explicit = { ...target, accessRules: { repository: { upload: [], manage_catalog: [] } } };
    const moderator = { ...member, userGroups: ["moderators"] };
    assert.equal(await canAccessRepository(viewer, circleId, read, access(explicit, moderator)), true);
    assert.equal(await canAccessRepository(viewer, circleId, { action: "upload" }, access(explicit, moderator)), false);
    assert.equal(await canAccessRepository(viewer, circleId, { action: "edit", document }, access(explicit, moderator)), false);
    const owner = { ...explicit, circleType: "user" as const, did: viewer, accessRules: { repository: { view: [] } } };
    assert.deepEqual(await getRepositoryAccess(viewer, circleId, access(owner, null)), {
        canReview: true, canUpload: true, canManage: true, canRecycle: true,
    });
});

test("Secret Circle membership, module enablement, lifecycle and circle binding are mandatory", async () => {
    const secret: Circle = { ...circle, visibility: "secret" };
    const forged = { ...secret, accessRules: { repository: { view: ["everyone"] } } };
    assert.equal(await canAccessRepository(viewer, circleId, read, access(forged, member)), false);
    assert.equal(await canAccessRepository(viewer, circleId, read, access(forged, null)), false);
    const platformAdmin = { ...access(secret, null), canEditAbout: async () => true, isSuperAdmin: true };
    assert.equal(await canAccessRepository(viewer, circleId, read, platformAdmin), false);
    assert.equal(await canAccessRepository(viewer, circleId, read, access(secret, member)), true);
    assert.equal(
        await canAccessRepository(viewer, circleId, read, access({ ...secret, enabledModules: [] }, member)),
        false,
    );
    assert.equal(
        await canAccessRepository(viewer, circleId, read, access({ ...secret, _id: new ObjectId() }, member)),
        false,
    );
    const admin = { ...member, userGroups: ["admins"] };
    assert.equal(
        await canAccessRepository(
            viewer,
            circleId,
            { action: "read", document: { ...document, circleId: otherId } },
            access(secret, admin),
        ),
        false,
    );
    assert.equal(
        await canAccessRepository(
            viewer,
            circleId,
            { action: "edit-category", category: { ...category, circleId: otherId } },
            access(secret, admin),
        ),
        false,
    );
    assert.equal(
        await canAccessRepository(viewer, circleId, read, access({ ...circle, publishStatus: "draft" }, member)),
        false,
    );

    for (const moderationStatus of ["paused", "suspended", "removed"] as const) {
        for (const target of [secret, { ...circle, circleType: "user", did: viewer } satisfies Circle]) {
            const dependencies = access({ ...target, moderationStatus }, admin);
            assert.equal(
                await canAccessRepository(viewer, circleId, read, dependencies),
                moderationStatus === "paused",
            );
            assert.equal(await canAccessRepository(viewer, circleId, { action: "upload" }, dependencies), false);
            assert.equal(
                await canAccessRepository(viewer, circleId, { action: "restore", document: recycled }, dependencies),
                false,
            );
        }
    }
});

test("private Repository delivery uses the canonical document or returns a neutral, non-cacheable denial", async () => {
    let genericReads = 0;
    let storageReads = 0;
    const invoke = (
        media: PrivateMedia,
        parent: unknown,
        membership: Member | null = member,
        owner: Circle = circle,
        authenticated = true,
    ) => {
        const handler = createPrivateMediaGetHandler({
            authenticate: async () => (authenticated ? viewer : undefined),
            findRecord: async () => media,
            findCircle: async () => {
                genericReads++;
                return circle;
            },
            isMember: async () => {
                genericReads++;
                return true;
            },
            canReadRepositoryMedia: (did, record) =>
                canReadRepositoryMedia(did, record, {
                    ...access(owner, membership),
                    findDocument: async () => parent,
                }),
            statObject: async () => {
                storageReads++;
            },
            getObject: async () => {
                storageReads++;
                return Readable.from([Buffer.from("content")]);
            },
        });
        const requestedId = mediaId.toHexString();
        return handler(new Request("http://localhost/private-media/" + requestedId), {
            params: Promise.resolve({ mediaId: requestedId }),
        });
    };

    for (const [record, parent] of [
        [repositoryMedia, null],
        [repositoryMedia, { ...document, lifecycle: null }],
        [repositoryMedia, { ...document, circleId: otherId }],
        [repositoryMedia, { ...document, _id: new ObjectId() }],
        [repositoryMedia, { ...document, mediaId: otherId }],
        [repositoryMedia, { ...document, contentType: "image/png" }],
        [repositoryMedia, { ...document, size: 8 }],
        [repositoryMedia, recycled],
        [
            { ...repositoryMedia, originalName: "bad\r\nX-Injection: 1.txt" },
            { ...document, originalFilename: "bad\r\nX-Injection: 1.txt" },
        ],
        [
            { ...repositoryMedia, originalName: "../notes.txt" },
            { ...document, originalFilename: "../notes.txt" },
        ],
        [
            { ...repositoryMedia, contentType: "image/png" },
            { ...document, contentType: "image/png" },
        ],
        [{ ...repositoryMedia, resourceId: undefined }, document],
        [{ ...repositoryMedia, resourceId: "invalid" }, document],
        [{ ...repositoryMedia, resourceId: otherId }, document],
        [{ ...repositoryMedia, resourceType: "post" }, document],
        [{ ...repositoryMedia, _id: new ObjectId() }, document],
    ] satisfies [PrivateMedia, unknown][]) {
        const response = await invoke(record, parent);
        assert.equal(response.status, 404);
        assert.equal(await response.text(), "Not found");
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(response.headers.get("content-disposition"), null);
        assert.equal(response.headers.get("content-security-policy"), null);
    }
    assert.equal((await invoke(repositoryMedia, document, member, circle, false)).status, 404);
    assert.equal((await invoke(repositoryMedia, document, { ...member, circleId: otherId })).status, 404);
    assert.equal((await invoke(repositoryMedia, document, null)).status, 404);
    assert.equal((await invoke(repositoryMedia, document, member, { ...circle, enabledModules: [] })).status, 404);
    assert.equal(storageReads, 0);
    assert.equal(genericReads, 0);

    const response = await invoke(repositoryMedia, document);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "content");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-type"), "application/octet-stream");
    assert.equal(
        response.headers.get("content-security-policy"),
        "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
    );
    assert.equal(response.headers.get("content-disposition"), "attachment; filename*=UTF-8''O%27Reilly.txt");
    assert.equal(storageReads, 2);
    assert.equal(genericReads, 0);
});

test("Repository filenames are encoded as one UTF-8 parameter and unsupported images never render inline", () => {
    const headers = getPrivateMediaResponseHeaders({
        ...repositoryMedia,
        originalName: "Café's (draft)!*;%.txt",
    });
    assert.equal(
        headers["Content-Disposition"],
        "attachment; filename*=UTF-8''Caf%C3%A9%27s%20%28draft%29%21%2A%3B%25.txt",
    );
    for (const [originalName, contentType] of [
        ["active.svg", "image/svg+xml"],
        ["notes.txt", "image/png"],
    ]) {
        const result = getPrivateMediaResponseHeaders({ ...repositoryMedia, originalName, contentType });
        assert.equal(result["Content-Type"], "application/octet-stream");
        assert.match(result["Content-Disposition"], /^attachment;/);
    }
});

test("Repository writes use the dedicated private namespace and generic circle cleanup cannot delete them", async () => {
    let stored: PrivateMedia | undefined;
    let objectWrites = 0;
    const dependencies = {
        ensureBucket: async () => {},
        putObject: async () => {
            objectWrites++;
        },
        removeObject: async () => {
            assert.fail("unexpected rollback");
        },
        insertRecord: async (record: PrivateMedia) => {
            stored = record;
            return { insertedId: mediaId };
        },
    };
    const input = {
        ownerType: "circle",
        circleId,
        resourceType: REPOSITORY_MEDIA_RESOURCE,
        resourceId: documentId.toHexString(),
        uploadedByDid: document.uploadedByDid,
        originalName: document.originalFilename,
        file: Buffer.from("content"),
    } as const;
    await assert.rejects(savePrivateFileWithDependencies({ ...input, originalName: "page.html" }, dependencies));
    await assert.rejects(savePrivateFileWithDependencies({ ...input, resourceId: undefined }, dependencies));
    assert.equal(objectWrites, 0);

    const info = await savePrivateFileWithDependencies(input, dependencies);
    assert.equal(info.url, "/private-media/" + mediaId.toHexString());
    assert.equal(objectWrites, 1);
    assert.equal(stored?.contentType, "text/plain");
    assert.ok(stored?.objectKey.startsWith("circle/" + circleId + "/repository/" + documentId.toHexString() + "/"));

    await assert.rejects(
        saveCircleOwnedFile({
            actorDid: viewer,
            ownerCircle: circle,
            resourceType: REPOSITORY_MEDIA_RESOURCE,
            file: input.file,
            fileName: "example",
            overwrite: false,
        }),
        /private document storage/,
    );
    await assert.rejects(
        deleteCirclePrivateFileWithDependencies(mediaId.toHexString(), circleId, {
            findRecord: async () => repositoryMedia,
            removeObject: async () => {
                assert.fail("generic deletion reached Repository bytes");
            },
            deleteRecord: async () => {
                assert.fail("generic deletion reached Repository metadata");
            },
        }),
        /document cleanup/,
    );
});
