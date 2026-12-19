import assert from "node:assert/strict";
import { test } from "node:test";
import { eventStart, initialAttendance, openingMessage } from "./event-attendance";

test("a new event starts in person and defaults to Kamooni for video", () => {
    assert.deepEqual(initialAttendance(null), { mode: "place", provider: "kamooni" });
    assert.deepEqual(initialAttendance({ isVirtual: true, kamooniMeeting: true }), {
        mode: "video",
        provider: "kamooni",
    });
    assert.deepEqual(initialAttendance({ isHybrid: true, kamooniMeeting: true }), {
        mode: "hybrid",
        provider: "kamooni",
    });
});

test("reopening an external or unfinished event does not create a room", () => {
    const virtualUrl = "https://example.invalid/meeting";
    for (const saved of [{ virtualUrl }, { isVirtual: true, virtualUrl }, { isVirtual: true }]) {
        assert.deepEqual(initialAttendance(saved), { mode: "video", provider: "external" });
    }
    assert.deepEqual(initialAttendance({ isVirtual: true, isHybrid: true, virtualUrl }), {
        mode: "hybrid",
        provider: "external",
    });
});

test("room times track the submitted start including the day boundary and all-day convention", () => {
    const day = "2026-12-19";
    assert.match(openingMessage(day, "12:00", false, false), /11\.45, 15 minuter/);
    assert.match(openingMessage(day, "00:00", false, true), /första rummet öppnar kl. 23\.45 dagen före/);
    assert.equal(eventStart(day, "12:00", true).toISOString(), day + "T00:00:00.000Z");
    assert.ok(
        openingMessage(day, "12:00", true, false).includes(
            new Date(Date.parse(day) - 900000).toTimeString().slice(0, 5).replace(":", "."),
        ),
    );
    assert.equal(openingMessage("", "", false, false), "Rummet öppnar 15 minuter före start.");
});
