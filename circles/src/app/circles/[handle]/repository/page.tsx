import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { RepositoryLibrary } from "@/components/modules/repository/repository-library";
import { getCircleRepositoryAccess } from "../circle-page-access";
import { getRepositoryStorageUsage, listRepositoryCategories, listRepositoryDocuments } from "./actions";

type Props = { params: Promise<{ handle: string }> };

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: Props): Promise<Metadata> {
    return (await getCircleRepositoryAccess((await params).handle)) ? { title: "Repository" } : {};
}

export default async function RepositoryPage({ params }: Props) {
    const access = await getCircleRepositoryAccess((await params).handle);
    if (!access) notFound();

    const { circleId, permissions } = access;
    const [documents, categories, usage] = await Promise.all([
        listRepositoryDocuments(circleId),
        listRepositoryCategories(circleId, { limit: 50 }),
        permissions.canReview ? getRepositoryStorageUsage(circleId) : undefined,
    ]);

    return (
        <RepositoryLibrary
            key={circleId}
            circleId={circleId}
            permissions={permissions}
            initialDocuments={documents}
            initialCategories={categories}
            initialUsage={usage}
        />
    );
}
