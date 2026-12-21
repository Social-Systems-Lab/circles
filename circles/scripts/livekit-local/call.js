import { Room, RoomEvent, Track } from "livekit-client";
export { Track };
const secure = location.protocol === "https:";
const prefix = secure ? "/meet-api" : "";
export async function post(path, control, { proof, point, eventId, alias } = {}) {
    const response = await fetch(prefix + "/" + path, {
        method: "POST",
        credentials: path === "watch" && !eventId ? "omit" : "same-origin",
        headers: {
            ...(eventId ? { "X-Meeting-Event": eventId } : {}),
            ...(control ? { Authorization: "Bearer " + control } : {}),
            ...(proof ? { "X-Meeting-Preview": proof } : {}),
            ...(alias ? { "X-Meeting-Alias": encodeURIComponent(alias) } : {}),
            ...(point ? { "X-Meeting-Point": point } : {}),
        },
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "Det gick inte att ändra rummet.");
    return data;
}

export function prepareRoom(sync, disconnected) {
    const next = new Room({
        dynacast: false,
        publishDefaults: { simulcast: false, stopMicTrackOnMute: true },
        reconnectPolicy: { nextRetryDelayInMs: () => null },
    });
    // Start playback from the click. No capture is requested on entry.
    next.startAudio().catch(() => {});

    for (const event of [
        RoomEvent.TrackSubscribed,
        RoomEvent.TrackUnsubscribed,
        RoomEvent.TrackMuted,
        RoomEvent.TrackUnmuted,
        RoomEvent.LocalTrackPublished,
        RoomEvent.LocalTrackUnpublished,
        RoomEvent.ParticipantConnected,
        RoomEvent.ParticipantDisconnected,
        RoomEvent.ActiveSpeakersChanged,
        RoomEvent.ParticipantAttributesChanged,
        RoomEvent.AudioPlaybackStatusChanged,
    ])
        next.on(event, sync);

    next.on(RoomEvent.Disconnected, () => disconnected(next));
    return next;
}
export async function connect(room, id) {
    const endpoint = (secure ? "wss://" : "ws://") + location.host + prefix;
    await room.connect(endpoint, id, { ...(secure ? {} : { rtcConfig: { iceServers: [] } }), maxRetries: 0 });
}
