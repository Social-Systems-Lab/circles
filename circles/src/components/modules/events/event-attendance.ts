import type { EventDisplay } from "@/models/models";
import { EVENT_JOIN_OPEN_MINUTES } from "./event-join-state";

export type AttendanceMode = "place" | "video" | "hybrid";
export type VideoProvider = "kamooni" | "external";

type SavedFormat = Pick<EventDisplay, "isVirtual" | "isHybrid" | "virtualUrl" | "kamooniMeeting">;

export function initialAttendance(event?: SavedFormat | null): { mode: AttendanceMode; provider: VideoProvider } {
    // Older hybrid events can have both flags. A saved external meeting must never silently become internal.
    const legacyOnline = event?.isVirtual == null && event?.isHybrid == null && !!event?.virtualUrl;
    const mode = event?.isHybrid ? "hybrid" : event?.isVirtual || legacyOnline ? "video" : "place";
    const provider = event?.kamooniMeeting || (mode === "place" && !event?.virtualUrl) ? "kamooni" : "external";
    return { mode, provider };
}

// Match the existing event payload, including date-only (UTC) all-day events.
export function eventStart(date: string, time: string, allDay: boolean) {
    return new Date(allDay ? date : date + "T" + time);
}

export function openingMessage(date: string, time: string, allDay: boolean, recurring: boolean) {
    const start = eventStart(date, time, allDay);
    const lead = EVENT_JOIN_OPEN_MINUTES + " minutes before the start";
    if (!Number.isFinite(start.getTime())) return "The room opens " + lead + ".";
    const opens = new Date(start.getTime() - EVENT_JOIN_OPEN_MINUTES * 60_000);
    const clock = opens.toTimeString().slice(0, 5);
    const yesterday = opens.toDateString() !== start.toDateString() ? " the previous day" : "";
    const subject = recurring ? "The first room" : "The room";
    return subject + " opens at " + clock + yesterday + ", " + lead + ".";
}
