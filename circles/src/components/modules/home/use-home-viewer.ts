"use client";

import { useHydratedUser } from "@/components/utils/use-hydrated-user";

export { useHydratedUser as useHydratedHomeUser };

export function useHomeViewer(viewerDid: string | null | undefined) {
    const user = useHydratedUser();
    return viewerDid && user?.did === viewerDid ? user : undefined;
}
