// authenticator.tsx
"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { checkAuth } from "./actions";
import { isPageAccessError } from "@/lib/page-action-access";
import { userAtom, authInfoAtom } from "@/lib/data/atoms";
import { useAtom } from "jotai";
import { LOG_LEVEL_TRACE, logLevel } from "@/lib/data/constants";
import { reconcilePushSubscriptionForAuthenticatedUser } from "@/lib/push/client-push";

export const Authenticator = () => {
    const pathname = usePathname();
    const [blockedPath, setBlockedPath] = useState<string>();
    const [authInfo, setAuthInfo] = useAtom(authInfoAtom);
    const [, setUser] = useAtom(userAtom);
    // Add a state to track initialization status
    const [isInitialized, setIsInitialized] = useState(false);

    useEffect(() => {
        if (logLevel >= LOG_LEVEL_TRACE) {
            console.log("useEffect.Authenticator.1");
        }

        // print current app version
        console.log(
            "%c🔵 Circles Version " + process.env.version + " 🔵%c",
            "background: #4A90E2; color: white; padding: 2px 4px; border-radius: 3px;",
            "background: none; color: #4A90E2; font-weight: bold;",
        );

        // Add this to ensure initialization on first load
        if (!isInitialized) {
            setIsInitialized(true);
            // Add a cache buster parameter to prevent stale data
            localStorage.setItem("cache_buster", Date.now().toString());
        }
    }, [isInitialized]);

    const checkAuthentication = useCallback(async () => {
        console.log("checkAuthentication: checkAuth");
        const response = await checkAuth().catch((error: unknown) => {
            if (!isPageAccessError(error)) throw error;
            // A denied page doesn't establish whether the session is valid.
            setBlockedPath(window.location.pathname);
            return null;
        });
        if (!response) return;
        if (response.authenticated) {
            console.log("checkAuthentication: checkAuth responded authenticated");
            setAuthInfo({ authStatus: "authenticated" });
            setUser(response.user);
            void reconcilePushSubscriptionForAuthenticatedUser();
        } else {
            console.log("checkAuthentication: checkAuth responded unauthenticated");
            setAuthInfo({ authStatus: "unauthenticated" });
            setUser(undefined);
        }
    }, [setAuthInfo, setUser]);

    useEffect(() => {
        // Run checkAuthentication with a slight delay to ensure components have initialized
        const timeoutId = setTimeout(() => {
            checkAuthentication();
        }, 50);
        return () => clearTimeout(timeoutId);
    }, [checkAuthentication]);

    useEffect(() => {
        if (!blockedPath || blockedPath === pathname) return;
        setBlockedPath(undefined);
        void checkAuthentication();
    }, [blockedPath, pathname, checkAuthentication]);

    switch (authInfo.authStatus) {
        default:
        case "authenticated":
            return null;
    }
};
