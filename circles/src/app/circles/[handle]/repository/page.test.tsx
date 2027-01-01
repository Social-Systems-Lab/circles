import assert from "node:assert/strict";
// @ts-expect-error The test module comes from the Bun runtime.
import { beforeEach, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { getRepositoryAccess } from "@/lib/data/repository-access";

type Permissions = NonNullable<Awaited<ReturnType<typeof getRepositoryAccess>>>;
const circleId = "0123456789abcdef01234567";
const member: Permissions = { canReview: false, canUpload: false, canManage: false, canRecycle: false };
const administrator: Permissions = { canReview: true, canUpload: true, canManage: true, canRecycle: true };
let access: { circleId: string; permissions: Permissions } | null;
const reads: string[] = [];

mock.module("../circle-page-access", () => ({ getCircleRepositoryAccess: async () => access }));
mock.module("next/navigation", () => ({
    notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
    },
}));
mock.module("@/components/modules/repository/repository-library", () => ({
    RepositoryLibrary: ({
        initialDocuments,
        initialUsage,
    }: {
        initialDocuments: { title: string };
        initialUsage?: { summary: string };
    }) => (
        <main>
            {initialDocuments.title}
            {initialUsage && <p>{initialUsage.summary}</p>}
        </main>
    ),
}));
mock.module("./actions", () => ({
    listRepositoryDocuments: async (id: string) => {
        reads.push("documents:" + id);
        return { title: "Synthetic private title" };
    },
    listRepositoryCategories: async (id: string) => {
        reads.push("categories:" + id);
        return {};
    },
    getRepositoryStorageUsage: async (id: string) => {
        reads.push("usage:" + id);
        return { summary: "Synthetic storage usage" };
    },
}));

const { default: Repository, generateMetadata } = await import("./page");
const props = { params: Promise.resolve({ handle: "synthetic-circle" }) };

beforeEach(() => {
    access = null;
    reads.length = 0;
});

test("a denied Repository request returns no route metadata and never queries Repository data", async () => {
    assert.deepEqual(await generateMetadata(props), {});
    await assert.rejects(Repository(props), /NEXT_NOT_FOUND/);
    assert.deepEqual(reads, []);
});

test("the page only reads and serializes administrator storage for an eligible administrator", async () => {
    access = { circleId, permissions: member };
    assert.deepEqual(await generateMetadata(props), { title: "Repository" });
    const html = renderToStaticMarkup(await Repository(props));
    assert.match(html, /Synthetic private title/);
    assert.doesNotMatch(html, /Synthetic storage usage/);
    assert.deepEqual(reads, ["documents:" + circleId, "categories:" + circleId]);

    reads.length = 0;
    access = { circleId, permissions: administrator };
    assert.match(renderToStaticMarkup(await Repository(props)), /Synthetic storage usage/);
    assert.deepEqual(reads, ["documents:" + circleId, "categories:" + circleId, "usage:" + circleId]);
});
