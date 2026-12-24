import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error Bun's mock API is available when run with bun test.
import { afterEach, beforeEach, mock, test } from "bun:test";
import { ObjectId } from "mongodb";
import { NextRequest } from "next/server";
import { validateInternalLoginRedirect } from "@/lib/auth/post-login-navigation";
import { middleware } from "@/middleware";
import { formatEventOccurrenceId } from "@/lib/event-occurrence";
import type { Circle, EventDisplay, EventInvitation, EventOccurrenceInvitation, UserPrivate } from "@/models/models";
import { canReadEventContent } from "./event-host-read-policy";
import type { EmailOptions } from "./email";

const circleId = new ObjectId().toString();
const secretHostId = new ObjectId().toString();
const eventId = new ObjectId().toString();
const startAt = new Date(Date.now() + 86_400_000);
const occurrenceStart = new Date(startAt.getTime() + 86_400_000);
const occurrenceId = formatEventOccurrenceId(eventId, occurrenceStart);
const recipient = {
    did: "did:example:recipient",
    email: "member@example.invalid",
    isEmailVerified: true,
    circleType: "user",
} as UserPrivate;
const userDid = recipient.did!;
const publicHost = { _id: circleId, circleType: "circle", handle: "public-host", enabledModules: ["events"] } as Circle;
const secretHost = { ...publicHost, _id: secretHostId, handle: "secret-host", visibility: "secret" } as Circle;
const makeEvent = (): EventDisplay => ({
    _id: eventId,
    circleId,
    title: "Park cleanup",
    description: "Bring gloves",
    createdBy: "did:example:organiser",
    createdAt: new Date(),
    stage: "open",
    visibility: "public",
    userGroups: [],
    startAt,
    endAt: new Date(startAt.getTime() + 3_600_000),
    location: { precision: 1, street: "1 Park Road", city: "Cape Town" },
    author: { name: "Alex", circleType: "user" },
    circle: publicHost,
});

let event: EventDisplay;
let invitations: EventInvitation[];
let occurrences: EventOccurrenceInvitation[];
let mail: EmailOptions[];
let failDelivery: boolean;
let secretMember: boolean;
let routePermitted: boolean;
let blockedHostId: string | undefined;
let occurrenceRsvp: boolean;
let bellRows: { _id: string; type: string; content: { eventId: string }; isRead: boolean }[];

mock.module("./db", () => ({
    EventInvitations: {
        findOne: async ({ eventId, userDid }: Pick<EventInvitation, "eventId" | "userDid">) =>
            invitations.find((invite) => invite.eventId === eventId && invite.userDid === userDid),
        find: ({ userDid }: { userDid: string }) => ({
            toArray: async () => invitations.filter((invite) => invite.userDid === userDid),
        }),
        updateOne: async ({ _id }: { _id: ObjectId }, { $setOnInsert }: { $setOnInsert: EventInvitation }) => {
            if (invitations.some((invite) => String(invite._id) === String(_id))) return { upsertedCount: 0 };
            invitations.push({ ...$setOnInsert, _id });
            return { upsertedCount: 1 };
        },
    },
    EventOccurrenceInvitations: {
        find: ({ userDid }: { userDid: string }) => ({
            toArray: async () => occurrences.filter((invite) => invite.userDid === userDid),
        }),
    },
    EventOccurrenceRsvps: { findOne: async () => (occurrenceRsvp ? { status: "none" } : null) },
}));
mock.module("@/lib/auth/auth", () => ({
    isAuthorized: async (_did: string, hostId: string) => routePermitted && hostId !== blockedHostId,
    getAuthenticatedUserDid: async () => userDid,
}));
mock.module("./notifications", () => ({
    listNotificationsForUser: async () => bellRows,
    getUnreadNotificationCountForUser: async () => bellRows.filter((row) => !row.isRead).length,
}));
mock.module("./circle", () => ({
    getCircleById: async (id: string) => (id === circleId ? publicHost : secretHost),
    isCirclePublished: () => true,
}));
mock.module("./member", () => ({ getMember: async () => null }));
mock.module("./email", () => ({
    sendEmail: async (options: EmailOptions) => {
        mail.push(options);
        if (failDelivery) throw new Error("test transport unavailable");
    },
}));
mock.module("./event", () => ({
    normalizeEventHostCircleIds: (event: EventDisplay) => [event.circleId, ...(event.hostCircleIds ?? [])],
    getEventById: async (id: string, viewerDid: string) => {
        if (id !== eventId && id !== occurrenceId) return null;
        const occurrence = id === occurrenceId;
        const occurrenceEntitlement = occurrence && occurrences.some((invite) => invite.userDid === viewerDid);
        const allowed = await canReadEventContent(
            event,
            { viewerDid, preEntitledPrivateEventIds: occurrenceEntitlement ? [eventId] : [] },
            {
                findCircles: async (ids) =>
                    [publicHost, secretHost].filter((host) => ids.some((id) => String(id) === host._id)),
                findMemberships: async () => (secretMember ? [{ userDid, circleId: secretHostId }] : []),
                findPrivateEntitledEventIds: async () =>
                    invitations.filter((invite) => invite.userDid === viewerDid).map((invite) => invite.eventId),
            },
        );
        if (!allowed) return null;
        return occurrence
            ? {
                  ...event,
                  seriesId: eventId,
                  occurrenceId,
                  occurrenceKey: occurrenceStart.getTime(),
                  startAt: occurrenceStart,
                  endAt: new Date(occurrenceStart.getTime() + 3_600_000),
              }
            : event;
    },
}));

const { emailNewEventInvitation, insertEventInvitation, listPendingEventInvitations } = await import(
    "./event-invitations"
);
const { GET: getNotifications } = await import("@/app/api/notifications/route");

const previousOrigin = process.env.CIRCLES_URL;
beforeEach(() => {
    process.env.CIRCLES_URL = "https://kamooni.example.invalid";
    event = makeEvent();
    invitations = [];
    occurrences = [];
    mail = [];
    failDelivery = false;
    secretMember = false;
    routePermitted = true;
    blockedHostId = undefined;
    occurrenceRsvp = false;
    bellRows = [];
});
afterEach(() => {
    if (previousOrigin === undefined) delete process.env.CIRCLES_URL;
    else process.env.CIRCLES_URL = previousOrigin;
});

async function invite() {
    const inserted = await insertEventInvitation(eventId, circleId, userDid);
    if (inserted) await emailNewEventInvitation(eventId, circleId, recipient);
    return inserted;
}

test("concurrent invitations persist one pending record and attempt one email", async () => {
    assert.deepEqual((await Promise.all([invite(), invite(), invite()])).sort(), [false, false, true]);
    assert.equal(invitations.length, 1);
    assert.equal(mail.length, 1);
    const [{ to, templateAlias, templateModel }] = mail;
    assert.equal(to, recipient.email);
    assert.equal(templateAlias, "event-invitation");
    assert.equal(templateModel.title, event.title);
    assert.match(templateModel.when, /UTC$/);
    assert.equal(templateModel.location, "1 Park Road, Cape Town");
    assert.equal(
        templateModel.actionUrl,
        `https://kamooni.example.invalid/circles/public-host/events/${eventId}?respond=1#event-rsvp`,
    );
});

test("delivery failure leaves an invitation in the Toolbox and does not retry on a duplicate", async () => {
    failDelivery = true;
    assert.equal(await invite(), true);
    assert.equal(await invite(), false);
    assert.equal(mail.length, 1);
    assert.deepEqual(await listPendingEventInvitations(userDid), [
        {
            id: eventId,
            href: `/circles/public-host/events/${eventId}#event-rsvp`,
            title: event.title,
            startAt,
            allDay: undefined,
            organiser: "Alex",
        },
    ]);
    assert.deepEqual(await listPendingEventInvitations("did:example:someone-else"), []);
});

test("accepted and declined legacy invitations are neither re-emailed nor displayed as pending", async () => {
    for (const status of ["accepted", "declined"] as const) {
        invitations = [
            { _id: new ObjectId(), eventId, circleId, userDid, status, createdAt: new Date(), updatedAt: new Date() },
        ];
        assert.equal(await invite(), false);
        assert.deepEqual(await listPendingEventInvitations(userDid), []);
    }
    assert.equal(mail.length, 0);
});

test("unverified addresses and members who already RSVP'd are skipped by the email sender", async () => {
    assert.equal(await insertEventInvitation(eventId, circleId, userDid), true);
    await emailNewEventInvitation(eventId, circleId, { ...recipient, isEmailVerified: false });
    assert.equal(mail.length, 0);
    assert.equal((await listPendingEventInvitations(userDid)).length, 1);

    event.userRsvpStatus = "interested";
    await emailNewEventInvitation(eventId, circleId, recipient);
    assert.equal(mail.length, 0);
    assert.deepEqual(await listPendingEventInvitations(userDid), []);
});

test("private event invitees can see the event only while they can read every host and open the RSVP route", async () => {
    event.visibility = "private";
    event.hostCircleIds = [secretHostId];
    assert.equal(await invite(), true);
    assert.equal(mail.length, 0, "the secret co-host bars delivery");
    assert.deepEqual(await listPendingEventInvitations(userDid), []);

    secretMember = true;
    routePermitted = false;
    assert.deepEqual(await listPendingEventInvitations(userDid), []);
    routePermitted = true;
    blockedHostId = circleId;
    await emailNewEventInvitation(eventId, circleId, recipient);
    assert.equal(mail.length, 1);
    assert.equal(
        mail[0].templateModel.actionUrl,
        `https://kamooni.example.invalid/circles/secret-host/events/${eventId}?respond=1#event-rsvp`,
    );
    assert.equal((await listPendingEventInvitations(userDid))[0]?.href, `/circles/secret-host/events/${eventId}#event-rsvp`);
    secretMember = false;
    assert.deepEqual(await listPendingEventInvitations(userDid), []);
});

test("authorized private invitations email once and disappear as soon as an existing RSVP is recorded", async () => {
    event.visibility = "private";
    assert.equal(await invite(), true);
    assert.equal(mail.length, 1);
    assert.equal((await listPendingEventInvitations(userDid)).length, 1);
    for (const status of ["going", "interested", "cancelled"] as const) {
        event.userRsvpStatus = status;
        assert.deepEqual(await listPendingEventInvitations(userDid), []);
    }
    assert.equal(await invite(), false);
    assert.equal(mail.length, 1);
});

test("the notifications endpoint offers the existing RSVP destination only for unanswered invitations", async () => {
    await insertEventInvitation(eventId, circleId, userDid);
    const base = { type: "event_invitation", content: { eventId } };
    bellRows = [
        { ...base, _id: "unread", isRead: false },
        { ...base, _id: "read", isRead: true },
        { ...base, _id: "wrong-occurrence", content: { eventId: occurrenceId }, isRead: true },
        { ...base, _id: "other-type", type: "event_approved", isRead: true },
    ];
    const fetchBell = async () => {
        const response = await getNotifications(new Request("https://kamooni.example.invalid/api/notifications"));
        assert.equal(response.status, 200);
        return response.json();
    };
    const initial = await fetchBell();
    const href = `/circles/public-host/events/${eventId}#event-rsvp`;
    assert.deepEqual(
        initial.notifications.map((row: { eventRsvpHref?: string }) => row.eventRsvpHref),
        [href, href, undefined, undefined],
    );
    assert.equal(initial.unreadCount, 1);

    for (const status of ["going", "interested", "cancelled", "waitlist"] as const) {
        event.userRsvpStatus = status;
        const answered = await fetchBell();
        assert.deepEqual(answered.notifications, bellRows);
        assert.equal(answered.unreadCount, 1);
    }
});

test("an occurrence CTA is scoped to the invited meeting and hidden without secret-host access", async () => {
    event.visibility = "private";
    event.hostCircleIds = [secretHostId];
    const now = new Date();
    occurrences.push({
        seriesId: eventId,
        occurrenceKey: occurrenceStart.getTime(),
        userDid,
        circleId,
        invitedBy: event.createdBy,
        createdAt: now,
        updatedAt: now,
        sentAt: now,
    });
    bellRows = [{ _id: "occurrence", type: "event_invitation", content: { eventId: occurrenceId }, isRead: false }];
    const fetchBell = async () =>
        (await getNotifications(new Request("https://kamooni.example.invalid/api/notifications"))).json();

    assert.equal((await fetchBell()).notifications[0]?.eventRsvpHref, undefined);
    secretMember = true;
    blockedHostId = circleId;
    assert.equal(
        (await fetchBell()).notifications[0]?.eventRsvpHref,
        `/circles/secret-host/events/${occurrenceId}#event-rsvp`,
    );
    occurrenceRsvp = true;
    assert.deepEqual((await fetchBell()).notifications, bellRows);
});

test("invites to private occurrences use the meeting date and lose pending visibility on an RSVP", async () => {
    event.visibility = "private";
    event.kamooniMeeting = true;
    event.isVirtual = true;
    const now = new Date();
    occurrences.push({
        seriesId: eventId,
        occurrenceKey: occurrenceStart.getTime(),
        userDid,
        circleId,
        invitedBy: event.createdBy,
        createdAt: now,
        updatedAt: now,
        sentAt: now,
    });
    const env: Record<string, string | undefined> = process.env;
    const previous = {
        NODE_ENV: env.NODE_ENV,
        CIRCLES_URL: env.CIRCLES_URL,
        KAMOONI_MAP_MEETING: env.KAMOONI_MAP_MEETING,
    };
    try {
        Object.assign(env, {
            NODE_ENV: "development",
            CIRCLES_URL: "http://localhost:3214",
            KAMOONI_MAP_MEETING: "site",
        });
        await emailNewEventInvitation(occurrenceId, circleId, recipient);
    } finally {
        for (const [k, v] of Object.entries(previous)) {
            if (v === undefined) delete env[k];
            else env[k] = v;
        }
    }
    assert.equal(mail[0]?.templateModel.meetingUrl, "http://localhost:3214/dev/meeting?event=" + occurrenceId);
    assert.equal(mail[0]?.templateModel.meetingEventId, occurrenceId);
    assert.equal(mail.length, 1);
    assert.match(mail[0].templateModel.actionUrl, new RegExp(`/events/${occurrenceId}\\?respond=1`));
    assert.deepEqual(
        (await listPendingEventInvitations(userDid)).map(({ id, startAt }) => [id, startAt]),
        [[occurrenceId, occurrenceStart]],
    );
    occurrenceRsvp = true;
    assert.deepEqual(await listPendingEventInvitations(userDid), []);
});

test("draft, review and cancelled events are excluded even when the invitee can read them", async () => {
    assert.equal(await insertEventInvitation(eventId, circleId, userDid), true);
    for (const stage of ["draft", "review", "cancelled"] as const) {
        event.stage = stage;
        await emailNewEventInvitation(eventId, circleId, recipient);
        assert.deepEqual(await listPendingEventInvitations(userDid), []);
    }
    assert.equal(mail.length, 0);
});

test("signed-out email invitees return to the RSVP controls after login", async () => {
    const destination = `/circles/secret-host/events/${occurrenceId}?respond=1#event-rsvp`;
    const request = new NextRequest(new URL(destination, "https://kamooni.example.invalid"));
    const response = await middleware(request);
    assert.equal(response?.status, 307);
    const loginUrl = new URL(response!.headers.get("location")!);
    assert.equal(loginUrl.pathname, "/login");
    assert.equal(validateInternalLoginRedirect(loginUrl.searchParams.get("redirectTo")), destination);
});

test("a bare shared event URL also returns signed-out visitors to the invitation", async () => {
    const path = `/circles/demo/events/${eventId}`;
    const response = await middleware(new NextRequest(new URL(path, "https://kamooni.example.invalid")));
    const login = new URL(response!.headers.get("location")!);
    assert.equal(login.pathname, "/login");
    assert.equal(login.searchParams.get("redirectTo"), path + "?respond=1#event-rsvp");
});

test("Toolbox links to the existing RSVP controls and omits pending identities from the timeline", () => {
    const source = readFileSync("src/components/layout/user-toolbox.tsx", "utf8");
    assert.match(source, /Awaiting response/);
    assert.match(source, /href=\{invitation.href\}/);
    assert.match(source, /!pendingIds.has\(event.occurrenceId \?\? String\(event._id\)\)/);
    assert.match(source, /events=\{timelineEvents\}/);
    const detail = readFileSync("src/components/modules/events/event-detail.tsx", "utf8");
    assert.match(detail, /id="event-rsvp"[\s\S]*renderRsvpControls\(\)/);
    const controls = detail.slice(detail.indexOf("const renderRsvpControls"), detail.indexOf("const videoEntry"));
    assert.match(controls, /onClick=\{onGoing\}/);
    assert.match(controls, /onRsvp\("interested"\)/);
    assert.match(controls, /hasInvitation \|\| attending/);
    assert.match(controls, /onClick=\{onCancelRsvp\}/);
    for (const state of ["attending", "interested", "declined"])
        assert.ok(controls.includes("aria-pressed={" + state + "}"));
    assert.match(detail, /Copy invite link/);
    assert.match(detail, /Open video lobby/);
});
