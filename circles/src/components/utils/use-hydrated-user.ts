"use client";

import { useStore } from "jotai";
import { useCallback, useSyncExternalStore } from "react";
import { userAtom } from "@/lib/data/atoms";

export function useHydratedUser() {
    const store = useStore();
    const subscribe = useCallback((notify: () => void) => store.sub(userAtom, notify), [store]);

    // Authenticator may finish while Next is still loading this boundary.
    // Hydrate with the server's empty atom, then read the live viewer.
    return useSyncExternalStore(
        subscribe,
        () => store.get(userAtom),
        () => undefined,
    );
}
