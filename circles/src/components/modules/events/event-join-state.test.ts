import { test } from "node:test";
import assert from "node:assert/strict";
import type { EventDisplay } from "@/models/models";
import { eventJoinEnd, getEventJoinState } from "./event-join-state";
import { eventEndsOnOrAfter } from "@/lib/event-dates";
import { configuredMeetingOrigin, externalMeetingUrl, eventMeetingPath, planningPath, meetingApiPath } from "@/lib/event-meeting";
import { googleCalendarUrl } from "@/lib/event-calendar";
import { isMeetingBridge } from "@/lib/meeting-bridge-auth";

const startAt = new Date("2026-03-15T13:00:00Z");
const endAt = new Date("2026-03-15T14:00:00Z");
const id = "0123456789abcdef01234567";
test("staging rooms require the opt-in, a dedicated bridge secret and internal host", () => {
    const origin = "https://staging.kamooni.org";
    const env = {
        NODE_ENV: "production" as const,
        CIRCLES_URL: origin,
        KAMOONI_MEETINGS_ENABLED: "true",
        KAMOONI_MEETING_BRIDGE: "0123456789abcdef".repeat(4),
        EMAIL_TRANSPORT: "mailpit",
    };
    const headers = new Headers({ host: "circles:3000", "x-meeting-bridge": env.KAMOONI_MEETING_BRIDGE });
    assert.equal(configuredMeetingOrigin(env), origin);
    assert.equal(isMeetingBridge(headers, env), true);
    for (const patch of [
        { CIRCLES_URL: "https://kamooni.org" },
        { CIRCLES_URL: origin + ".example.invalid" },
        { EMAIL_TRANSPORT: "postmark" },
        { KAMOONI_MEETING_BRIDGE: "" },
        { KAMOONI_MEETINGS_ENABLED: "false" },
    ]) {
        assert.equal(configuredMeetingOrigin({ ...env, ...patch }), undefined);
        assert.equal(isMeetingBridge(headers, { ...env, ...patch }), false);
    }
    headers.set("host", "staging.kamooni.org");
    assert.equal(isMeetingBridge(headers, env), false);
    headers.set("host", "circles:3000");
    headers.set("x-meeting-bridge", "a".repeat(64));
    assert.equal(isMeetingBridge(headers, env), false);
    const occurrenceId = id + "_" + +startAt;
    const event = {
        _id: id,
        occurrenceId,
        isVirtual: true,
        stage: "open",
        kamooniMeeting: true,
        startAt,
        endAt,
    } as EventDisplay;
    const path = "/meet/" + occurrenceId;
    assert.equal(getEventJoinState(event, { local: true, origin, now: startAt })?.href, path);
    assert.equal(new URL(googleCalendarUrl(event, origin)).searchParams.get("details"), origin + path);
    assert.equal(externalMeetingUrl(origin + path), "");
    assert.equal(externalMeetingUrl(origin + "/%6deet/" + id), "");
    assert.equal(externalMeetingUrl("https://meet.kamooni.org/test"), "");
});
test("production meeting links and private bridge require the exact production configuration", () => {
    const origin = "https://kamooni.org";
    const env = {
        NODE_ENV: "production" as const,
        CIRCLES_URL: origin,
        EMAIL_TRANSPORT: "postmark",
        KAMOONI_MEETINGS_ENABLED: "true",
        KAMOONI_MEETING_TARGET: "production",
        KAMOONI_MEETING_BRIDGE: "0123456789abcdef".repeat(4),
    };
    const headers = new Headers({ host: "circles:3000", "x-meeting-bridge": env.KAMOONI_MEETING_BRIDGE });
    assert.equal(configuredMeetingOrigin(env), origin);
    assert.equal(isMeetingBridge(headers, env), true);
    for (const patch of [
        { CIRCLES_URL: "https://staging.kamooni.org", EMAIL_TRANSPORT: "mailpit" },
        { CIRCLES_URL: origin + ".example.invalid" },
        { EMAIL_TRANSPORT: "mailpit" },
        { KAMOONI_MEETING_TARGET: undefined },
        { KAMOONI_MEETING_BRIDGE: "invalid" },
        { KAMOONI_MEETINGS_ENABLED: "false" },
    ]) {
        assert.equal(configuredMeetingOrigin({ ...env, ...patch }), undefined);
        assert.equal(isMeetingBridge(headers, { ...env, ...patch }), false);
    }
    headers.set("host", "kamooni.org");
    assert.equal(isMeetingBridge(headers, env), false);
    assert.equal(planningPath(origin), "/meet/new");
    assert.equal(meetingApiPath(origin), "/meet-api");
    const occurrenceId = id + "_" + +startAt;
    const event = { _id: id, occurrenceId, isVirtual: true, stage: "open", kamooniMeeting: true, startAt, endAt } as EventDisplay;
    const path = "/meet/" + occurrenceId;
    assert.equal(getEventJoinState(event, { local: true, origin, now: startAt })?.href, path);
    assert.equal(new URL(googleCalendarUrl(event, origin)).searchParams.get("details"), origin + path);
    assert.equal(externalMeetingUrl(origin + path), "");
});

function state(patch: Partial<EventDisplay> = {}, delta = 0, local = true) {
    return getEventJoinState(
        { _id: id, isVirtual: true, kamooniMeeting: true, startAt, endAt, stage: "open", ...patch } as EventDisplay,
        { local, now: new Date(+startAt + delta) },
    );
}
test("calendar links require the configured development site and a canonical room", () => {
    const env = { NODE_ENV: "development", KAMOONI_MAP_MEETING: "site", CIRCLES_URL: "http://localhost:3214" };
    const origin = configuredMeetingOrigin(env);
    assert.equal(origin, env.CIRCLES_URL);
    for (const patch of [
        { NODE_ENV: "production" },
        { KAMOONI_MAP_MEETING: "" },
        { CIRCLES_URL: "http://localhost:3214@other.invalid" },
    ]) {
        assert.equal(configuredMeetingOrigin({ ...env, ...patch }), undefined);
    }
    assert.equal(eventMeetingPath(id + "&token=untrusted"), "");
    for (const link of [
        "https://kamooni.org/%63ircles/private",
        "https://example.invalid/dev/meeting?event=" + id,
        "http://localhost:3214/dev/meeting?event=" + id,
        "https://user:password@example.invalid",
        "https://example.invalid/\r\nURL:bad",
    ])
        assert.equal(externalMeetingUrl(link), "");
    const google = (patch: Partial<EventDisplay>, site?: string) =>
        new URL(
            googleCalendarUrl(
                {
                    _id: id,
                    title: "Å & B + C",
                    stage: "open",
                    startAt,
                    endAt,
                    kamooniMeeting: true,
                    isVirtual: true,
                    ...patch,
                } as EventDisplay,
                site,
            ),
        ).searchParams;
    const link = origin + state()!.href!;
    assert.equal(google({}, origin).get("location"), link);
    assert.equal(google({}, origin).get("details"), link);
    assert.equal(google({}).get("details"), "");
    assert.equal(google({ isOccurrenceCancelled: true }, origin).get("details"), "");
    const location = { city: "Växjö", precision: 1 };
    assert.equal(google({ isVirtual: false, location }, origin).get("location"), location.city);
    const external = "https://meet.example.invalid/?k=1%2B2&n=abc";
    const hybrid = google({ isHybrid: true, kamooniMeeting: false, location, virtualUrl: external }, origin);
    assert.equal(hybrid.get("details"), external);
    assert.equal(hybrid.get("text"), "Å & B + C");
    assert.equal(hybrid.get("location"), location.city);
});

test("all-day rooms include the full last calendar date on both server and client", () => {
    const first = new Date("2026-03-29T00:00:00.000Z");
    const last = new Date("2026-03-31T00:00:00.000Z");
    const open = (event: Partial<EventDisplay>, now: string) => state(event, Date.parse(now) - +startAt)?.isEnabled;
    const day = { allDay: true, startAt: first, endAt: first };
    assert.equal(open(day, "2026-03-28T23:44:59.999Z"), false);
    assert.equal(open(day, "2026-03-28T23:45:00.000Z"), true);
    assert.equal(open(day, "2026-03-29T16:30:00Z"), true);
    assert.equal(open(day, "2026-03-29T23:59:59.999Z"), true);
    assert.equal(open(day, "2026-03-30T00:00:00.000Z"), true);
    assert.equal(open({ ...day, endAt: undefined }, "2026-03-29T22:00:00Z"), true);
    assert.equal(open({ ...day, stage: "cancelled" }, "2026-03-29T12:00:00Z"), false);
    const multi = { ...day, endAt: last, isHybrid: true, isVirtual: false };
    assert.equal(open(multi, "2026-03-31T18:00:00Z"), true);
    assert.equal(open(multi, "2026-04-01T00:00:00Z"), true);
    assert.equal(eventJoinEnd(multi as EventDisplay), Date.parse("2026-03-31T23:59:59.999Z"));
    const from = new Date("2026-03-31T12:00:00Z");
    assert.deepEqual(eventEndsOnOrAfter(from), {
        $or: [{ endAt: { $gte: from } }, { allDay: true, endAt: { $gte: last } }],
    });
    assert.equal(+last, Date.parse("2026-03-31"));
});

test("internal rooms stay available past the scheduled end and default duration", () => {
    for (const patch of [{}, { kamooniMeeting: false, virtualUrl: "https://example.invalid/video" }]) {
        assert.equal(state(patch, -900001)?.isEnabled, false);
        assert.equal(state(patch, -900000)?.isEnabled, true);
        assert.equal(state(patch, 3600000)?.isEnabled, true);
        assert.equal(state(patch, 3600001)?.isEnabled, !patch.virtualUrl);
        assert.equal(state({ ...patch, endAt: undefined }, 7200001)?.isEnabled, !patch.virtualUrl);
    }
});
test("physical events and non-Site modes never expose internal meetings", () => {
    assert.equal(state({ isVirtual: false }), null);
    assert.equal(state({}, 0, false), null);
    assert.equal(state({ isVirtual: false, isHybrid: true })?.href, "/dev/meeting?event=" + id);
    assert.equal(
        state({ kamooniMeeting: false, virtualUrl: "https://example.invalid/video" })?.href,
        "https://example.invalid/video",
    );
});
test("only open non-cancelled occurrences can be joined", () => {
    for (const stage of ["draft", "review", "cancelled"] as const) assert.equal(state({ stage })?.isEnabled, false);
    assert.equal(state({ isOccurrenceCancelled: true })?.isEnabled, false);
    assert.equal(state({ startAt: new Date(NaN) })?.isEnabled, false);
    const recurrence = { frequency: "daily", interval: 1 } as const;
    const first = state({ recurrence })?.href;
    assert.equal(first, state({ recurrence, occurrenceId: id + "_" + +startAt })?.href);
    assert.notEqual(first, state({ recurrence, occurrenceId: id + "_" + (+startAt + 86400000) })?.href);
});
