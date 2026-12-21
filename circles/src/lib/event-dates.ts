// All-day fields are inclusive calendar dates, stored as UTC midnight by the
// event form. Use the same calendar on the server and in every browser.
type EventDates = { startAt: Date | string; endAt?: Date | string | null; allDay?: boolean };

export function eventEndDate(event: EventDates): Date | undefined {
    const raw = event.endAt ?? (event.allDay ? event.startAt : undefined);
    if (raw == null) return;
    const end = new Date(raw);
    if (event.allDay) end.setUTCHours(23, 59, 59, 999);
    return end;
}

export function eventEndsOnOrAfter(from: Date) {
    const day = new Date(from);
    day.setUTCHours(0, 0, 0, 0);
    return { $or: [{ endAt: { $gte: from } }, { allDay: true, endAt: { $gte: day } }] };
}
