import { eventMeetingPath, getMeetingEventId } from "@/lib/event-meeting";
import { eventEndDate } from "@/lib/event-dates";
import type { EventDisplay } from "@/models/models";

export const EVENT_JOIN_OPEN_MINUTES = 15;
const DEFAULT_JOIN_WINDOW_AFTER_START_MS = 2 * 60 * 60 * 1000;

export type EventJoinState = {
    href?: string;
    internal?: boolean;
    isEnabled: boolean;
    isMissingLink: boolean;
    label: string;
    title: string;
};

type GetEventJoinStateOptions = {
    canManageMissingLink?: boolean;
    missingLinkLabel?: string;
    now?: Date;
    local?: boolean;
    origin?: string;
};

export function eventJoinEnd(event: EventDisplay) {
    const end = eventEndDate(event)?.getTime();
    return end !== undefined && Number.isFinite(end)
        ? end
        : new Date(event.startAt).getTime() + DEFAULT_JOIN_WINDOW_AFTER_START_MS;
}

export function getEventJoinState(
    event: EventDisplay,
    {
        canManageMissingLink = false,
        missingLinkLabel = "Missing link",
        now = new Date(),
        local = false,
        origin,
    }: GetEventJoinStateOptions = {},
): EventJoinState | null {
    if (!event.isVirtual && !(local && event.isHybrid)) {
        return null;
    }

    const internal = local && event.kamooniMeeting === true;
    const id = getMeetingEventId(event);
    const href = internal ? eventMeetingPath(id, origin) : event.virtualUrl?.trim();
    if (!event.isVirtual && !internal && !href) return null;
    const start = event.startAt ? new Date(event.startAt as any) : null;

    if (!href) {
        if (!canManageMissingLink) {
            return null;
        }

        return {
            isEnabled: false,
            isMissingLink: true,
            label: missingLinkLabel,
            title: "Add a join link to this online event.",
        };
    }

    const state = (enabled: boolean, localTitle: string, externalTitle: string): EventJoinState => ({
        href,
        isEnabled: enabled,
        isMissingLink: false,
        label: internal ? (enabled ? "Join video meeting" : "Video lobby") : "Join",
        title: internal ? localTitle : externalTitle,
        ...(internal ? { internal: true } : {}),
    });
    if (event.stage === "cancelled" || event.isOccurrenceCancelled || event.occurrenceStatus === "cancelled") {
        return state(false, "This event has been cancelled.", "This event has been cancelled.");
    }
    const invalidStart = !start || !Number.isFinite(start.getTime());
    if (internal && (event.stage !== "open" || !id || invalidStart)) {
        return state(false, "Meeting unavailable.", "");
    }
    if (start && !invalidStart) {
        if (now.getTime() < start.getTime() - EVENT_JOIN_OPEN_MINUTES * 60_000) {
            return state(
                false,
                `Opens ${EVENT_JOIN_OPEN_MINUTES} minutes before the start.`,
                `Available ${EVENT_JOIN_OPEN_MINUTES} minutes before start`,
            );
        }
        if (!internal && now.getTime() > eventJoinEnd(event)) {
            return state(false, "This event has ended.", "This event has ended.");
        }
    }
    return state(true, "Join video meeting", "Join event");
}
