"use client";
import { atom, useStore, useSetAtom } from "jotai";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import Image from "next/image";
import { usePathname, useRouter } from "next/navigation";
import { Eye, Video } from "lucide-react";
import { useMeetingOrigin } from "./use-event-join";
import { eventMeetingPath, meetingApiPath } from "@/lib/event-meeting";
import { contentPreviewAtom } from "@/lib/data/atoms";

type Invite = { handle: string; eventId: string; title: string; cover?: string; enabled: boolean };
const invitations = atom<Invite[]>([]);
export const pendingMeetingAction = atom<{ eventId: string; role: "watch" | "join"; expires: number } | null>(null);
const empty: Invite[] = [];
export function useMeetingInvitations() {
    // The global feed can finish before a streamed profile hydrates.
    const store = useStore();
    const subscribe = useCallback((notify: () => void) => store.sub(invitations, notify), [store]);
    return useSyncExternalStore(
        subscribe,
        () => store.get(invitations),
        () => empty,
    );
}

export function MeetingInvitationFeed() {
    const api = meetingApiPath(useMeetingOrigin());
    const set = useSetAtom(invitations);
    const path = usePathname();
    const enabled = path === "/explore" || path.startsWith("/circles/") || path === "/";
    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        const { signal } = controller;
        let timer: ReturnType<typeof setTimeout>;
        async function poll() {
            try {
                const response = await fetch(api + "/meeting-invitations", {
                    credentials: "omit",
                    cache: "no-store",
                    signal,
                });
                const items = response.ok ? await response.json() : [];
                if (!signal.aborted) set(Array.isArray(items) ? items : []);
            } catch {
                if (!signal.aborted) set([]);
            }
            if (!signal.aborted) timer = setTimeout(poll, 5000);
        }
        void poll();
        return () => {
            controller.abort();
            clearTimeout(timer);
            set([]);
        };
    }, [api, enabled, set]);
    return null;
}

export function ProfileMeetingInvite({ handle }: { handle?: string }) {
    const origin = useMeetingOrigin();
    const invite = useMeetingInvitations().find((item) => item.handle === handle);
    const setAction = useSetAtom(pendingMeetingAction);
    const close = useSetAtom(contentPreviewAtom);
    const router = useRouter();
    if (!origin || !invite) return null;
    const enter = (role: "watch" | "join") => {
        // A pasted URL cannot request automatic participation. Only a recent in-app click can do that.
        setAction({ eventId: invite.eventId, role, expires: Date.now() + 30000 });
        close(undefined);
        router.push(invite.eventId ? eventMeetingPath(invite.eventId, origin) : "/dev/meeting");
    };
    return (
        <section
            data-live-invite
            className="my-3 w-full max-w-lg overflow-hidden rounded-2xl border border-emerald-200 bg-emerald-50 text-left"
        >
            {invite.cover && (
                <Image
                    width={540}
                    height={180}
                    unoptimized
                    alt=""
                    className="h-28 w-full object-cover"
                    src={invite.cover}
                />
            )}
            <div className="p-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-emerald-800">
                    <Video size={16} /> In a meeting
                </div>
                <div className="my-2 text-base font-semibold leading-tight text-emerald-950">{invite.title}</div>
                <div className="flex flex-wrap gap-2 text-sm font-medium">
                    <button className="rounded-lg bg-emerald-800 px-3 py-2 text-white" onClick={() => enter("join")}>
                        Join meeting
                    </button>
                    {invite.enabled && (
                        <button
                            className="flex items-center gap-1 rounded-lg border bg-white px-3 py-2 text-emerald-900"
                            onClick={() => enter("watch")}
                        >
                            <Eye size={16} />
                            Watch anonymously
                        </button>
                    )}
                </div>
            </div>
        </section>
    );
}
