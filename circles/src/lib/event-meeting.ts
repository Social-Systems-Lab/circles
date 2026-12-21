import type { EventDisplay } from "@/models/models";

type Environment = Record<string, string | undefined>;
type MeetingEvent = Partial<
    Pick<
        EventDisplay,
        | "_id"
        | "occurrenceId"
        | "recurrence"
        | "startAt"
        | "stage"
        | "isOccurrenceCancelled"
        | "occurrenceStatus"
        | "isVirtual"
        | "isHybrid"
        | "kamooniMeeting"
        | "virtualUrl"
    >
>;

// No request headers, cookies, invitation fragments or LiveKit credentials in a shareable URL.
export const stagingMeetingOrigin = "https://staging.kamooni.org";
export const productionMeetingOrigin = "https://kamooni.org";

export function isDeployedMeetingOrigin(origin?: string): origin is typeof stagingMeetingOrigin | typeof productionMeetingOrigin {
    return origin === stagingMeetingOrigin || origin === productionMeetingOrigin;
}

export function configuredMeetingOrigin(env: Environment): string | undefined {
    if (env.NODE_ENV === "production") {
        if (env.KAMOONI_MEETINGS_ENABLED !== "true" || !/^[a-f0-9]{64}$/.test(env.KAMOONI_MEETING_BRIDGE ?? ""))
            return;
        if (env.CIRCLES_URL === stagingMeetingOrigin && env.EMAIL_TRANSPORT === "mailpit" && !env.KAMOONI_MEETING_TARGET)
            return stagingMeetingOrigin;
        if (
            env.CIRCLES_URL === productionMeetingOrigin &&
            env.EMAIL_TRANSPORT === "postmark" &&
            env.KAMOONI_MEETING_TARGET === "production"
        )
            return productionMeetingOrigin;
        return;
    }
    if (env.NODE_ENV !== "development" || env.KAMOONI_MAP_MEETING !== "site") return;
    const origin = env.CIRCLES_URL;
    if (origin === "http://localhost:3213" || origin === "http://localhost:3214") return origin;
}

export function getMeetingEventId(event: MeetingEvent) {
    const id = String(event.occurrenceId ?? event._id ?? "");
    if (event.recurrence && !id.includes("_") && event.startAt) return id + "_" + new Date(event.startAt).getTime();
    return id;
}

export function eventMeetingPath(id: string, origin?: string) {
    if (!/^[a-f0-9]{24}(?:_(?:0|[1-9]\d{0,14}))?$/.test(id)) return "";
    if (isDeployedMeetingOrigin(origin)) return "/meet/" + id;
    return "/dev/meeting?event=" + id;
}

export function planningPath(origin?: string) {
    return isDeployedMeetingOrigin(origin) ? "/meet/new" : "/dev/meeting/events";
}

export function meetingApiPath(origin?: string) {
    return isDeployedMeetingOrigin(origin) ? "/meet-api" : "";
}

export function eventMeetingUrl(event: MeetingEvent, origin?: string) {
    if (
        !origin ||
        !event.kamooniMeeting ||
        !(event.isVirtual || event.isHybrid) ||
        event.stage !== "open" ||
        event.isOccurrenceCancelled ||
        event.occurrenceStatus === "cancelled"
    )
        return "";
    const path = eventMeetingPath(getMeetingEventId(event), origin);
    return path ? origin + path : "";
}

// An external URL must never be treated as an internally generated room.
export function externalMeetingUrl(value: unknown, httpsOnly = true) {
    if (typeof value !== "string" || !value || /[\r\n]/.test(value)) return "";
    try {
        const url = new URL(value);
        if ((url.protocol !== "https:" && (httpsOnly || url.protocol !== "http:")) || url.username || url.password)
            return "";
        const host = url.hostname.replace(/\.$/, "");
        const path = decodeURIComponent(url.pathname).replace(/\\/g, "/").replace(/\/+/g, "/");
        const internal = host === "kamooni.org" || host.endsWith(".kamooni.org");
        if (
            host === "localhost" ||
            host.endsWith(".localhost") ||
            /^127\./.test(host) ||
            host === "[::1]" ||
            /^\/dev\/meeting(?:\/|$)/i.test(path) ||
            host === "meet.kamooni.org" ||
            (internal && /^\/(?:meet|meet-api|circles|chat|private-media|storage|event-invitations)(?:\/|$)/i.test(path))
        )
            return "";
        return url.href;
    } catch {
        return "";
    }
}

export function calendarMeetingUrl(event: MeetingEvent, origin?: string) {
    if (event.kamooniMeeting) return eventMeetingUrl(event, origin);
    // Older events may have a URL without either format flag.
    return event.isVirtual !== false || event.isHybrid ? externalMeetingUrl(event.virtualUrl, false) : "";
}
