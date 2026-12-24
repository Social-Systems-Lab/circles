import { configuredMeetingOrigin, eventMeetingUrl, externalMeetingUrl } from "@/lib/event-meeting";
import { formatEventOccurrenceId, getRecurringOccurrenceStarts } from "@/lib/event-occurrence";
import type { EventGuestInvitation, UserPrivate } from "@/models/models";
import { Circles, Events, EventRsvps, EventOccurrenceRsvps, getDb } from "./db";
import { hashToken, sendEmail } from "./email";
import { getEventById } from "./event";
import { resolveGuestInvitationTarget } from "./event-guest-invitations";
import { findEventInvitationHost } from "./event-invitations";

const minute = 60_000;

export async function sendMeetingReminders(now = new Date()) {
    const db = await getDb();
    const deliveries = db.collection<{ _id: string; expiresAt: Date }>("meetingReminders");
    await deliveries.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    const guests = db.collection<EventGuestInvitation>("eventGuestInvitations");
    const until = new Date(+now + 10 * minute);
    const origin = configuredMeetingOrigin(process.env);
    const result = { sent: 0, failed: 0 };
    const candidates = Events.find({
        stage: "open",
        allDay: { $ne: true },
        startAt: { $lte: until },
        $and: [
            { $or: [{ isVirtual: true }, { isHybrid: true }] },
            { $or: [{ startAt: { $gt: now } }, { recurrence: { $type: "object" } }] },
        ],
    });

    for await (const event of candidates) {
        const eventId = String(event._id);
        const starts = event.recurrence
            ? getRecurringOccurrenceStarts(
                  { startAt: event.startAt, recurrence: event.recurrence },
                  { from: new Date(+now + 1), to: until },
              )
            : [event.startAt];
        for (const start of starts) {
            const occurrenceKey = event.recurrence ? +start : null;
            const id = event.recurrence ? formatEventOccurrenceId(eventId, start) : eventId;
            const when =
                new Intl.DateTimeFormat("en-GB", {
                    timeZone: "UTC",
                    dateStyle: "medium",
                    timeStyle: "short",
                }).format(start) + " UTC";
            const deliver = async (to: string, title: string, meetingUrl: string, actionUrl?: string) => {
                if (!meetingUrl && !actionUrl) return;
                // Claim once across concurrent ticks, account + guest duplicates, and ambiguous provider timeouts.
                const _id = hashToken(JSON.stringify([id, +start, to.trim().toLowerCase()]));
                const claim = await deliveries.updateOne(
                    { _id },
                    { $setOnInsert: { expiresAt: new Date(+start + 86400000) } },
                    { upsert: true },
                );
                if (!claim.upsertedCount) return;
                await sendEmail({
                    to,
                    templateAlias: "meeting-reminder",
                    templateModel: {
                        title,
                        when,
                        meetingUrl,
                        actionUrl,
                        ...(meetingUrl && event.kamooniMeeting && { meetingEventId: id }),
                    },
                });
                result.sent++;
            };
            const members = new Set([event.createdBy]);
            for await (const response of EventRsvps.find({ eventId })) {
                if (response.status === "going") members.add(response.userDid);
                else members.delete(response.userDid);
            }
            if (occurrenceKey !== null) {
                for await (const response of EventOccurrenceRsvps.find({ seriesId: eventId, occurrenceKey })) {
                    if (response.status === "going") members.add(response.userDid);
                    else members.delete(response.userDid);
                }
            }
            for (const did of members) {
                try {
                    const user = (await Circles.findOne(
                        { did, circleType: "user" },
                        { projection: { email: 1, isEmailVerified: 1, accountStatus: 1 } },
                    )) as UserPrivate | null;
                    if (
                        !user?.email ||
                        !user.isEmailVerified ||
                        (user.accountStatus && user.accountStatus !== "active")
                    )
                        continue;
                    const current = await getEventById(id, did);
                    if (
                        !current ||
                        current.stage !== "open" ||
                        current.isOccurrenceCancelled ||
                        +new Date(current.startAt) !== +start
                    )
                        continue;
                    const host = await findEventInvitationHost(current, current.circleId, did, false);
                    if (!host) continue;
                    const meetingUrl = current.kamooniMeeting
                        ? eventMeetingUrl(current, origin)
                        : externalMeetingUrl(current.virtualUrl);
                    const action = new URL(
                        "/circles/" + host.handle + "/events/" + id + "?respond=1#event-rsvp",
                        process.env.CIRCLES_URL,
                    );
                    await deliver(user.email, current.title, meetingUrl, action.href);
                } catch {
                    result.failed++;
                }
            }
            for await (const guest of guests.find({ eventId, occurrenceKey, status: "going" })) {
                try {
                    const target = await resolveGuestInvitationTarget(guest);
                    if (!target || +target.schedule.startAt !== +start) continue;
                    const current = target.event.kamooniMeeting
                        ? eventMeetingUrl({ ...target.event, occurrenceId: id }, origin)
                        : externalMeetingUrl(target.event.virtualUrl);
                    // Never disclose changed details, an invitation token or a newly added link to a guest.
                    if (current && current === guest.details.meetingUrl)
                        await deliver(guest.email, guest.details.title, current);
                } catch {
                    result.failed++;
                }
            }
        }
    }
    return result;
}
