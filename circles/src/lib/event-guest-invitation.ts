import { eventMeetingUrl, externalMeetingUrl } from "./event-meeting";
import type { Event, EventDisplay, EventGuestInvitation } from "@/models/models";

export const MAX_GUEST_INVITE_RECIPIENTS = 10;
export const GUEST_INVITATION_PATH = "/event-invitations";
export const GUEST_INVITATION_TOKEN = /^[a-f0-9]{64}$/;

type GuestMeeting = Partial<
    Pick<EventDisplay, "_id" | "stage" | "occurrenceId" | "isOccurrenceCancelled" | "kamooniMeeting" | "allowMeetingGuests" | "visibility">
>;
export type GuestInvitationPreview = GuestMeeting &
    Pick<
        Event,
        "title" | "description" | "location" | "isVirtual" | "isHybrid" | "virtualUrl" | "startAt" | "endAt" | "allDay"
    >;

export const guestResponseLabel = {
    pending: "Awaiting response",
    going: "Attending",
    interested: "Interested",
    declined: "Not interested",
} as const;

export function isGuestResponse(value: unknown): value is Exclude<EventGuestInvitation["status"], "pending"> {
    return value === "going" || value === "interested" || value === "declined";
}

export function guestInvitationDetails(
    event: GuestMeeting & Pick<Event, "title" | "description" | "location" | "isHybrid" | "isVirtual" | "virtualUrl">,
    meetingOrigin?: string,
): EventGuestInvitation["details"] {
    const address = [event.location?.street, event.location?.city, event.location?.region, event.location?.country]
        .filter(Boolean)
        .join(", ");
    const meetingUrl = event.kamooniMeeting
        ? eventMeetingUrl(event, meetingOrigin)
        : event.isVirtual || event.isHybrid
          ? externalMeetingUrl(event.virtualUrl)
          : "";

    const description = (event.description || "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\bhttps?:\/\/[^\s<>]+/gi, "")
        .replace(/\s+/g, " ")
        .trim();
    return {
        title: event.title,
        description: description.length > 500 ? `${description.slice(0, 497).trimEnd()}…` : description,
        location:
            (event.isHybrid ? [address, "Online"].filter(Boolean).join(" / ") : event.isVirtual ? "Online" : address) ||
            "Location to be confirmed",
        meetingUrl,
    };
}

export function guestInvitationPreviewKey(event: GuestInvitationPreview, meetingOrigin?: string): string {
    return JSON.stringify([
        guestInvitationDetails(event, meetingOrigin),
        new Date(event.startAt).getTime(),
        new Date(event.endAt).getTime(),
        !!event.allDay,
    ]);
}

export function formatGuestInvitationWhen(startAt: Date, endAt: Date, allDay = false): string {
    const format = new Intl.DateTimeFormat("en-ZA", {
        dateStyle: "long",
        timeStyle: allDay ? undefined : "short",
        timeZone: "UTC",
    });
    const range = format.formatRange(new Date(startAt), new Date(endAt));
    return `${range} ${allDay ? "(all day)" : "UTC"}`;
}

export type EventGuestInviteeRow = Pick<EventGuestInvitation, "email" | "status"> & { deliveryConfirmed: boolean };
