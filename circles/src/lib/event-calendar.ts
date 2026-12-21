import { format } from "date-fns";
import type { EventDisplay } from "@/models/models";
import { calendarMeetingUrl } from "./event-meeting";

export function googleCalendarUrl(event: EventDisplay, meetingOrigin?: string) {
    const formatGoogle = (date: Date) => (date ? format(new Date(date), "yyyyMMdd'T'HHmmss") : "");
    const meeting = calendarMeetingUrl(event, meetingOrigin);
    const params = new URLSearchParams({
        action: "TEMPLATE",
        text: event.title || "Event",
        details: [event.description, meeting].filter(Boolean).join("\n\n"),
        dates: formatGoogle(event.startAt) + "/" + formatGoogle(event.endAt),
    });
    const address = event.location?.city || event.location?.region || event.location?.country;
    const location = event.isHybrid ? address || meeting : event.isVirtual ? meeting : address;
    if (location) params.set("location", location);
    return "https://calendar.google.com/calendar/render?" + params.toString();
}
