import { NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { POST as checkModuleAccess } from "@/app/api/access/route";
import { getEventAction } from "@/app/circles/[handle]/events/actions";
import { getMeetingEventId } from "@/lib/event-meeting";
import { eventJoinEnd, getEventJoinState } from "@/components/modules/events/event-join-state";
import { Circles, Events } from "@/lib/data/db";
import { getEventById } from "@/lib/data/event";
import { readAuthToken } from "@/lib/auth/cookie";

// Resolve the primary host from storage. Neither the caller nor a copied URL
// selects the circle used by the normal event detail permission checks.
export async function POST(request: NextRequest) {
    const key = process.env.KAMOONI_MEETING_BRIDGE;
    const origin = process.env.CIRCLES_URL;
    const id = request.headers.get("x-meeting-event") ?? "";
    const denied = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    if (
        process.env.NODE_ENV !== "development" ||
        process.env.KAMOONI_MAP_MEETING !== "site" ||
        !key ||
        request.headers.get("x-meeting-bridge") !== key ||
        !["http://localhost:3213", "http://localhost:3214"].includes(origin ?? "") ||
        "http://" + request.headers.get("host") !== origin ||
        !/^[a-f0-9]{24}(?:_\d{1,15})?$/.test(id)
    )
        return denied();
    try {
        const record = await Events.findOne(
            { _id: new ObjectId(id.slice(0, 24)), kamooniMeeting: true },
            { projection: { circleId: 1, stage: 1, visibility: 1 } },
        );
        if (!record || !ObjectId.isValid(record.circleId)) return denied();
        const circle = await Circles.findOne(
            { _id: new ObjectId(record.circleId) },
            { projection: { handle: 1, name: 1, isPublic: 1, visibility: 1, accessRules: 1, publishStatus: 1 } },
        );
        if (!circle?.handle) return denied();
        const guest = !readAuthToken(request.cookies);
        const publicCircle =
            circle.isPublic !== false &&
            circle.visibility !== "secret" &&
            (!circle.publishStatus || circle.publishStatus === "published") &&
            (circle.accessRules?.events?.view ?? ["everyone"]).includes("everyone");
        if (guest && (!publicCircle || record.visibility !== "public" || record.stage !== "open")) return denied();
        const access = await checkModuleAccess(
            new Request(origin + "/api/access", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ circleHandle: circle.handle, moduleHandle: "events" }),
            }),
        );
        if (!access.ok || !(await access.json()).authorized) return denied();
        // The anonymous read uses the normal content and occurrence policy without a member identity.
        // Keep the authenticated action (including its feature permissions) unchanged.
        const event = guest ? await getEventById(id, "") : await getEventAction(circle.handle, id);
        if (!event?.kamooniMeeting || getMeetingEventId(event) !== id || String(event.circleId) !== String(circle._id))
            return denied();
        const join = getEventJoinState(event, { local: true });
        if (!join?.internal) return denied();
        const isPublic =
            publicCircle && event.visibility === "public" && event.stage === "open" && !event.isOccurrenceCancelled;
        if (guest && !isPublic) return denied();
        const guestsAllowed = isPublic && event.allowMeetingGuests === true;
        const image = event.images?.[0]?.fileInfo?.url ?? "";
        const path = image.startsWith(origin + "/") ? image.slice(origin!.length) : image;
        const prefix = "/storage/" + record.circleId + "/";
        const cover =
            path.startsWith(prefix) &&
            /^event_image_[a-z0-9_-]+\.(?:png|jpe?g|webp|gif)$/i.test(path.slice(prefix.length))
                ? path
                : undefined;
        return NextResponse.json(
            {
                title: event.title,
                description: event.description?.slice(0, 1200),
                starts: new Date(event.startAt).getTime(),
                allDay: !!event.allDay,
                hybrid: !!event.isHybrid,
                organizer: circle.name,
                cover,
                guest,
                guestsAllowed,
                isPublic,
                href: "/circles/" + encodeURIComponent(circle.handle) + "/events/" + id,
                allowed: join.isEnabled && (!guest || guestsAllowed),
                reason: guest && !guestsAllowed ? "Logga in för att delta i det här mötet." : join.title,
                ends: eventJoinEnd(event),
            },
            { headers: { "Cache-Control": "no-store" } },
        );
    } catch {
        return denied();
    }
}
