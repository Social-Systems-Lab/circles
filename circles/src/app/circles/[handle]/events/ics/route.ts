import { calendarEventFields, calendarEventLines, escapeICS, foldLines } from "@/lib/event-ics";
import { configuredMeetingOrigin } from "@/lib/event-meeting";
import { eventEndDate, eventEndsOnOrAfter } from "@/lib/event-dates";
import { expandRecurringOccurrenceDisplays } from "@/lib/event-occurrence";
import { EventOccurrences, Events } from "@/lib/data/db";
import { getCircleByHandle, isCirclePublished } from "@/lib/data/circle";
import { eventHostCircleMatch } from "@/lib/data/event";
import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { canReadCircleContent, filterEventsByContentReadPolicy } from "@/lib/data/event-host-read-policy";
import type { Circle, Event, EventOccurrence } from "@/models/models";
import { getCircleIcsRouteOverrides } from "@/lib/data/ics-route-test-dependencies";

function slugifyForFilename(s: string): string {
    const base = s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-+|-+$)/g, "");
    return base || "events";
}

const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "private, no-store" } });

type CircleIcsDependencies = {
    authenticate: typeof getAuthenticatedUserDid;
    findCircle: (handle: string) => Promise<Circle | null>;
    findEvents: (circleId: string, query: { stage: "open"; endingAtOrAfter: Date; limit: 500 }) => Promise<Event[]>;
    findOccurrences: (seriesIds: string[]) => Promise<EventOccurrence[]>;
    circlePolicyDependencies?: Parameters<typeof canReadCircleContent>[2];
    contentPolicyDependencies?: Parameters<typeof filterEventsByContentReadPolicy>[2];
};

const defaultDependencies: CircleIcsDependencies = {
    authenticate: getAuthenticatedUserDid,
    findCircle: getCircleByHandle,
    findOccurrences: async (seriesIds) => EventOccurrences.find({ seriesId: { $in: seriesIds } }).toArray(),
    findEvents: async (circleId, query) => {
        const upcoming = await Events.find({
            ...eventHostCircleMatch(circleId),
            stage: query.stage,
            $and: [eventEndsOnOrAfter(query.endingAtOrAfter)],
        })
            .sort({ startAt: 1 })
            .limit(query.limit)
            .toArray();
        if (!configuredMeetingOrigin(process.env)) return upcoming;
        // A series may still have future dates after its first occurrence has ended.
        const continuing = await Events.find({
            ...eventHostCircleMatch(circleId),
            stage: query.stage,
            endAt: { $lt: query.endingAtOrAfter },
            $nor: [eventEndsOnOrAfter(query.endingAtOrAfter)],
            kamooniMeeting: true,
            "recurrence.frequency": { $exists: true },
        })
            .sort({ startAt: -1 })
            .limit(query.limit)
            .toArray();
        return [...upcoming, ...continuing];
    },
};

function createCircleIcsGetHandler(dependencies: CircleIcsDependencies = defaultDependencies) {
    return async function GET(_req: Request, ctx: { params: Promise<{ handle: string }> }): Promise<Response> {
        try {
            const deps = { ...dependencies, ...getCircleIcsRouteOverrides() };
            const { handle } = await ctx.params;
            if (!handle) {
                return notFound();
            }

            const viewerDid = await deps.authenticate();
            const circle = await deps.findCircle(handle);
            if (
                !circle ||
                !circle._id ||
                !isCirclePublished(circle) ||
                !(await canReadCircleContent(circle, viewerDid, deps.circlePolicyDependencies))
            ) {
                return notFound();
            }

            // Only include published, upcoming events for this circle
            const now = new Date();
            const circleIdStr = String(circle._id);
            const candidates = await deps.findEvents(circleIdStr, {
                stage: "open",
                endingAtOrAfter: now,
                limit: 500,
            });
            const events = await filterEventsByContentReadPolicy(
                candidates,
                { viewerDid, routeHostId: circleIdStr, requiredStage: "open" },
                deps.contentPolicyDependencies,
            );

            const calName = `${circle.name || circle.handle || "Circle"} Events`;
            const calDesc = `Upcoming events for ${circle.name || circle.handle || "this circle"} on Circles`;

            const lines: string[] = [
                "BEGIN:VCALENDAR",
                "VERSION:2.0",
                "PRODID:-//Circles//Events Feed//EN",
                "CALSCALE:GREGORIAN",
                "METHOD:PUBLISH",
                `X-WR-CALNAME:${escapeICS(calName)}`,
                `X-WR-CALDESC:${escapeICS(calDesc)}`,
            ];

            const local = configuredMeetingOrigin(process.env);
            const series = events.filter((event) => local && event.kamooniMeeting && event.recurrence);
            const states = series.length ? await deps.findOccurrences(series.map((event) => String(event._id))) : [];
            const entries = events.flatMap((event): (Event & { occurrenceId?: string })[] => {
                if (!local || !event.kamooniMeeting || !event.recurrence) return [event];
                const start = new Date(event.startAt);
                const duration = Math.max(0, +(eventEndDate(event) ?? start) - +start);
                // Bound infinite rules. Keep a distant first date already in the feed.
                const range = { from: new Date(+now - duration), to: new Date(Math.max(+start, +now + 90 * 86400000)) };
                return expandRecurringOccurrenceDisplays(
                    { ...event, recurrence: event.recurrence },
                    range,
                    states.filter((state) => state.seriesId === String(event._id)),
                ).filter((item) => !item.isOccurrenceCancelled);
            });
            for (const event of entries.sort((a, b) => +new Date(a.startAt) - +new Date(b.startAt)).slice(0, 500)) {
                const id = event.occurrenceId ?? String(event._id);
                const fields = calendarEventFields(event, handle, id);
                // The aggregate feed has never exported precise map coordinates.
                if (event.location && (!event.isVirtual || event.isHybrid)) {
                    const { street, city, region, country } = event.location;
                    fields.location =
                        [street, city, region, country].filter(Boolean).join(", ") ||
                        (event.isHybrid ? "Online" : undefined);
                }
                lines.push(...calendarEventLines(fields));
            }
            lines.push("END:VCALENDAR");

            const ics = foldLines(lines);
            const filename = `${slugifyForFilename(circle.handle || circle.name || "events")}.ics`;

            return new Response(ics, {
                status: 200,
                headers: {
                    "Content-Type": "text/calendar; charset=utf-8",
                    "Content-Disposition": `inline; filename="${filename}"`,
                    "Cache-Control": "private, no-store",
                },
            });
        } catch (err) {
            console.error("Error generating ICS feed:", err);
            return notFound();
        }
    };
}

export const GET = createCircleIcsGetHandler();
