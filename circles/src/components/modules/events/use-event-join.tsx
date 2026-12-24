"use client";
import { createContext, useContext, useEffect, useState } from "react";
import type { EventDisplay } from "@/models/models";
import { getEventJoinState } from "./event-join-state";

const SiteContext = createContext<string | undefined>(undefined);
export function LocalMeetingProvider({ value, children }: { value: string | undefined; children: React.ReactNode }) {
    return <SiteContext.Provider value={value}>{children}</SiteContext.Provider>;
}
export const useMeetingOrigin = () => useContext(SiteContext);
export const useLocalMeetings = () => !!useMeetingOrigin();

export function useEventJoin(event: EventDisplay, options: Parameters<typeof getEventJoinState>[1]) {
    const origin = useMeetingOrigin();
    const local = !!origin;
    const internal = local && event.kamooniMeeting === true;
    const [now, setNow] = useState<Date>();
    useEffect(() => {
        if (!internal) return;
        setNow(new Date());
        const timer = setInterval(() => setNow(new Date()), 15000);
        return () => clearInterval(timer);
    }, [internal]);
    // Keep the first render deterministic across a time boundary and don't
    // offer an actionable button until Next navigation is ready.
    if (internal && !now)
        return {
            internal: true,
            href: undefined,
            label: "Join video meeting",
            isEnabled: false,
            isMissingLink: false,
            title: "Checking meeting time…",
        };
    return getEventJoinState(event, { ...options, local, origin, now });
}
