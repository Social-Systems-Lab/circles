"use client";

import Link from "next/link";
import { eventMeetingPath, meetingApiPath } from "@/lib/event-meeting";
import { useMeetingOrigin } from "@/components/modules/events/use-event-join";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Script from "next/script";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useAtom, useAtomValue } from "jotai";
import { userAtom } from "@/lib/data/atoms";
import { pendingMeetingAction } from "@/components/modules/events/meeting-invitations";
import HostTools from "./host-tools";
import CallPanel, { EventSummary, GuestNudge } from "./call-panel";
import { UsersRound, PanelRightClose, Maximize2 } from "lucide-react";
import { contentPreviewAtom } from "@/lib/data/atoms";
import { MapDisplay } from "@/components/map/map";
import GlobalNav from "@/components/layout/global-nav";
import { CirclePicture } from "@/components/modules/circles/circle-picture";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import {
    Copy,
    Check,
    Eye,
    Globe,
    MapPin,
    MapPinOff,
    Mic,
    MicOff,
    Video,
    VideoOff,
    PhoneOff,
    UserRound,
    AudioLines,
    LayoutGrid,
    MonitorUp,
    MonitorOff,
    Maximize,
} from "lucide-react";
import "./meeting.css";

function isHost(person) {
    return person.attributes.meetingRole ? person.attributes.meetingRole === "host" : person.name === "Alex";
}

function site(person) {
    if (person.attributes.profileHandle) {
        if (!person.attributes.meetingPoint) return null;
        const { lng, lat, source } = JSON.parse(person.attributes.meetingPoint);
        return { lng, lat, name: source === "profile" ? "Public profile location" : "Selected meeting location" };
    }
    return isHost(person) ? { name: "Solgläntan", lng: -62, lat: 36 } : { name: "Månbukten", lng: 16, lat: 12 };
}
function avatar(name, picture) {
    return { name, circleType: "user", picture: picture ? { url: picture } : undefined };
}

function Media({ track }) {
    const ref = useRef(null);
    useEffect(() => {
        const element = ref.current;
        track.attach(element);
        return () => {
            track.detach(element);
        };
    }, [track]);
    return track.kind === "video" ? <video ref={ref} muted autoPlay playsInline /> : <audio ref={ref} autoPlay />;
}

function Portrait({ person, small = false }) {
    const camera = person.getTrackPublication("camera");
    return camera?.track && !camera.isMuted ? (
        <Media track={camera.track} />
    ) : (
        <CirclePicture size={small ? "52px" : "70px"} circle={avatar(person.name, person.attributes.profilePicture)} />
    );
}

function Participant({ person, focus, inspect, minimized }) {
    const mic = person.getTrackPublication("microphone");
    const sound = person.getTrackPublication("screen_share_audio");
    const speaking = person.isSpeaking && person.isMicrophoneEnabled;
    return (
        <article hidden={minimized} className={"tile" + (speaking ? " speaking" : "")}>
            <Portrait person={person} />
            {!person.isLocal && mic?.track && <Media track={mic.track} />}
            {!person.isLocal && sound?.track && <Media track={sound.track} />}
            {inspect && (
                <button className="inspect-tile" aria-label={"View profile for " + person.name} onClick={inspect} />
            )}
            <span className="badge">
                {speaking ? <AudioLines /> : person.isMicrophoneEnabled ? <Mic /> : <MicOff />}
                {person.name}
                {person.isLocal ? " (you)" : ""}
                {isHost(person) ? " · Host" : ""}
            </span>
            {focus && (
                <button className="locate-person" aria-label={"Center on " + person.name} onClick={focus}>
                    <MapPin />
                </button>
            )}
        </article>
    );
}

// Keep marker instances stable when speakers change. Never mix meeting IDs
// with database IDs or use meeting data to authorize profile actions.
const profiles = new WeakMap();
function meetingPin(person) {
    const place = site(person);
    const handle = person.attributes.profileHandle;
    if (!place) return null;
    if (profiles.get(person)?.point !== person.attributes.meetingPoint || !profiles.has(person)) {
        profiles.set(person, {
            point: person.attributes.meetingPoint,
            profile: {
                _id: "local-meeting-" + person.identity,
                ...avatar(person.name, person.attributes.profilePicture),
                handle,
                mission: isHost(person) ? "Meeting host" : "Meeting participant",
                description: handle ? undefined : "Guest profile with a fictional location.",
                location: { city: place.name, lngLat: { lng: place.lng, lat: place.lat } },
                images: handle
                    ? undefined
                    : [
                          {
                              name: "Test profile",
                              type: "image/webp",
                              fileInfo: {
                                  url: "/images/default-heroes/kamooni-hero-0" + (isHost(person) ? 1 : 2) + ".webp",
                              },
                          },
                      ],
            },
        });
    }
    const camera = person.getTrackPublication("camera");
    return {
        id: person.identity,
        ...place,
        profile: profiles.get(person).profile,
        speaking: person.isSpeaking && person.isMicrophoneEnabled,
        node: camera?.track && !camera.isMuted ? <Media track={camera.track} /> : null,
    };
}

export default function Meeting({ mapboxKey, siteMode = false }) {
    const pathname = usePathname();
    const router = useRouter();
    const origin = useMeetingOrigin();
    const apiPath = meetingApiPath(origin);
    const remoteId = pathname.match(/^\/meet\/([a-f0-9]{24}(?:_(?:0|[1-9]\d{0,14}))?)$/)?.[1];
    const compact = siteMode && (apiPath ? !remoteId : pathname !== "/dev/meeting");
    const hasMap = !!mapboxKey;
    const [panel, setPanel] = useAtom(contentPreviewAtom);
    const viewer = useAtomValue(userAtom);
    const [alias, setAlias] = useState("");
    const [intent, setIntent] = useAtom(pendingMeetingAction);
    const [panelVisible, setPanelVisible] = useState(true);
    const profileOpen = !!panel?.content?._id?.startsWith("local-meeting-");
    const panelShown = panelVisible || profileOpen;
    const [ready, setReady] = useState(false);
    const [session, setSession] = useState(null);
    const search = useSearchParams();
    const requested = apiPath
        ? (remoteId ?? "")
        : siteMode && !compact && search.has("event")
          ? search.get("event") || "invalid"
          : "";
    const eventId = session?.eventId ?? requested;
    const meetingHref = eventId ? eventMeetingPath(eventId, origin) || "/dev/meeting?event=invalid" : "/dev/meeting";
    const [snapshot, setSnapshot] = useState(null);
    const status = snapshot?.id === eventId ? snapshot.status : null;
    const event = status?.event;
    const blocked = eventId && status && !event?.allowed;
    const differentRoom = session && !compact && requested !== eventId;
    const [preview, setPreview] = useState(null);
    const [placement, setPlacement] = useState(null);
    const [focus, setFocus] = useState(null);
    const [profile, setProfile] = useState(null);
    const [discover, setDiscover] = useState(false);
    const [mapView, setMapView] = useState(hasMap);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [copied, setCopied] = useState(false);
    const [, redraw] = useState(0);
    const current = useRef(null);
    const room = session?.room;
    const me = room?.localParticipant;
    const watching = session?.role === "watch";
    const host = session?.role === "host";
    const full = !!(room && siteMode && !compact);
    const guest = eventId ? event?.guest : !viewer;
    const canInvite = !!(
        me?.attributes.profileHandle &&
        !watching &&
        (!eventId || (event?.isPublic && event.guestsAllowed))
    );
    const pinned = me?.attributes.demoGlobe === "on";
    const people = room
        ? [...(watching ? [] : [me]), ...room.remoteParticipants.values()].filter((p) => !p.permissions?.hidden)
        : [];
    const presenters = people.filter((p) => p.getTrackPublication("screen_share")?.track);
    const leader = people.find(isHost);
    const recording = leader?.attributes.recording === "on" || status?.recording;
    const transcribing = leader?.attributes.transcribing === "on" || status?.transcribing;
    const presenting = presenters.length > 0;
    useEffect(() => {
        if (presenting) setMapView(false);
    }, [presenting]);
    // Keep every audio element mounted. Only the visible tile changes in the dock.
    const featured = compact
        ? (people.find((p) => p === room?.activeSpeakers[0] && !p.isLocal) ??
          people.find((p) => !p.isLocal && p.isCameraEnabled) ??
          people.find((p) => !p.isLocal) ??
          me)
        : null;
    const shared = people.filter((p) => p.attributes.demoGlobe === "on");
    const selected = shared.find((p) => p.identity === profile);
    const pins = siteMode
        ? shared.map(meetingPin).filter(Boolean)
        : shared.map((person) => ({
              id: person.identity,
              ...site(person),
              node: (
                  <button
                      aria-label={"View profile for " + person.name}
                      onClick={() => setProfile(person.identity)}
                      className={"map-person" + (person.isSpeaking && person.isMicrophoneEnabled ? " talking" : "")}
                  >
                      <span className="portrait">
                          <Portrait person={person} small />
                      </span>
                      <span>{person.name}</span>
                  </button>
              ),
          }));
    // The local room advertises one invented meeting place, never an attendee's pin.
    const meetingEntry = {
        id: "local-meeting",
        lng: -22,
        lat: 24,
        node: (
            <button className="meeting-entry" aria-label="Open map meeting" onClick={() => setDiscover(true)}>
                <Video size={24} />
                <span>Map meeting in progress</span>
            </button>
        ),
    };
    const mapPins = room ? pins : status?.active ? [meetingEntry] : [];
    const focusedPoint = pins.find((pin) => pin.id === focus?.identity)?.profile?.location.lngLat;
    // A second click on the same participant should center the map again after a pan.
    const mapFocus = useMemo(() => (focus && focusedPoint ? { ...focusedPoint } : null), [focus, focusedPoint]);
    useEffect(() => {
        if (focus && !focusedPoint) setFocus(null);
    }, [focus, focusedPoint]);
    useEffect(() => {
        if (siteMode && pinned && me?.attributes.profileHandle) setFocus({ identity: me.identity });
    }, [siteMode, pinned, me]);
    const panelPerson = people.find((p) => "local-meeting-" + p.identity === panel?.content?._id);
    useEffect(() => {
        const id = panel?.content?._id;
        if (!siteMode || !panel) return;
        if (!id?.startsWith("local-meeting-")) {
            if (!compact) setPanel(undefined);
            return;
        }
        if (compact || !panelPerson || (panel.content.location && !pins.some((pin) => pin.profile === panel.content)))
            setPanel(undefined);
    }, [siteMode, panel, compact, panelPerson, pins, setPanel]);

    function inspect(person) {
        const pin = pins.find((p) => p.id === person.identity);
        const content = pin?.profile ?? {
            _id: "local-meeting-" + person.identity,
            ...avatar(person.name, person.attributes.profilePicture),
            handle: person.attributes.profileHandle,
            mission: isHost(person) ? "Host" : "Participant",
        };
        setPanel({ type: "user", content });
    }
    useEffect(() => {
        if (compact || !mapView) setPlacement(null);
    }, [compact, mapView]);
    useEffect(() => {
        if (!siteMode || !pinned || !me?.attributes.profileHandle || !session?.control) return;
        const check = () => window.KamooniCall.post("check-pin", session.control, { eventId }).catch(() => {});
        const timer = setInterval(check, 8000);
        return () => clearInterval(timer);
    }, [siteMode, session, me, pinned, eventId]);

    const refresh = useCallback(async () => {
        try {
            const headers = {};
            if (eventId)
                headers["X-Meeting-Event"] = /^[a-f0-9]{24}(?:_\d{1,15})?$/.test(eventId) ? eventId : "invalid";
            if (session?.control) headers.Authorization = "Bearer " + session.control;
            const response = await fetch(apiPath + "/status", {
                headers,
                credentials: eventId ? "same-origin" : "omit",
                cache: "no-store",
            });
            if (!response.ok && response.status !== 404) throw Error("Meeting unavailable");
            setSnapshot({ id: eventId, status: { ...(await response.json()), denied: response.status === 404 } });
        } catch {
            setSnapshot({ id: eventId, status: { error: "Meeting service unavailable. Retrying…" } });
        }
    }, [apiPath, eventId, session]);
    useEffect(() => {
        if (compact && !room) return;
        refresh();
        const timer = setInterval(refresh, eventId ? 5000 : 2000);
        return () => clearInterval(timer);
    }, [compact, room, eventId, refresh]);
    useEffect(() => {
        setPreview(null);
        setDiscover(false);
        setError("");
        setCopied(false);
    }, [eventId]);
    useEffect(() => {
        return () => {
            const previous = current.current;
            current.current = null;
            previous?.disconnect();
        };
    }, []);
    useEffect(() => {
        if (!selected) setProfile(null);
    }, [selected]);
    useEffect(() => {
        if (!status?.active) setDiscover(false);
    }, [status?.active]);
    const run = useCallback(async (task) => {
        setBusy(true);
        setError("");
        try {
            await task();
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy(false);
        }
    }, []);
    const clear = useCallback(() => {
        setPlacement(null);
        setPanelVisible(true);
        setFocus(null);
        current.current = null;
        setSession(null);
        setPreview(null);
        setProfile(null);
    }, []);
    const leave = useCallback(async () => {
        const previous = current.current;
        clear();
        setMapView(hasMap);
        await previous?.disconnect();
        await refresh();
    }, [clear, hasMap, refresh]);
    const previewRole = useCallback(
        (role) => {
            setDiscover(false);
            if (!siteMode) {
                setPreview({ role, profile: { name: role === "host" ? "Alex" : "Kim" } });
                return;
            }
            run(async () => {
                const result = await window.KamooniCall.post("preview-" + role, undefined, { eventId });
                setAlias("");
                setPreview({ role, eventId, ...result });
            });
        },
        [eventId, siteMode, run],
    );
    const join = useCallback(
        (role) => {
            setDiscover(false);
            run(async () => {
                const api = window.KamooniCall;
                const next = api.prepareRoom(
                    () => redraw((n) => n + 1),
                    (closed) => {
                        if (current.current !== closed) return;
                        clear();
                        setMapView(hasMap);
                        refresh();
                        setError("The meeting connection ended.");
                    },
                );
                try {
                    const { id, control } = await api.post(role, undefined, {
                        eventId,
                        proof: role === "watch" ? undefined : preview?.proof,
                        alias: role !== "watch" && preview?.guest ? alias.trim() : undefined,
                    });
                    if (current.current) {
                        // An observer becoming visible stays in the same view.
                        const previous = current.current;
                        clear();
                        await previous.disconnect();
                    }
                    current.current = next;
                    await api.connect(next, id);
                    if (current.current === next) {
                        setPanelVisible(!window.matchMedia("(max-width: 767px)").matches);
                        if (eventId) setMapView(false);
                        setSession({ room: next, role, control, eventId });
                    }
                } catch (err) {
                    if (current.current === next) await leave();
                    throw err;
                } finally {
                    setPreview(null);
                    await refresh();
                }
            });
        },
        [alias, clear, eventId, hasMap, leave, preview, refresh, run],
    );
    function change(path, point) {
        setPlacement(null);
        if (path === "unpin") setFocus(null);
        run(async () => {
            await window.KamooniCall.post(path, session.control, { point, eventId });
            await refresh();
        });
    }
    function togglePin() {
        if (pinned) return change("unpin");
        if (!me.attributes.profileHandle) return change("pin");
        run(async () => {
            const { available } = await window.KamooniCall.post("placement", session.control, { eventId });
            setMapView(true);
            setPlacement({ available });
        });
    }
    function showView(map) {
        setMapView(map);
        if (compact || differentRoom) router.push(meetingHref);
    }
    const handled = useRef(null);
    useEffect(() => {
        if (!intent || compact || !ready || !status || handled.current === intent) return;
        handled.current = intent;
        setIntent(null);
        if (room || intent.eventId !== eventId || intent.expires < Date.now() || blocked || !status.active || busy)
            return;
        if (intent.role === "watch") {
            if (status.enabled) join("watch");
        } else previewRole("join");
    }, [intent, compact, ready, status, room, setIntent, eventId, blocked, busy, join, previewRole]);
    if (compact && !room) return null;
    return (
        <section
            className={"map-call" + (siteMode ? " site-call" : "") + (compact ? " call-dock" : "")}
            aria-label="Map meeting"
        >
            <Script
                src={apiPath + "/meeting.js"}
                onReady={() => setReady(true)}
                onError={() => setError("Could not load the meeting service.")}
            />
            {!siteMode && (
                <GlobalNav>
                    <nav aria-label="Meeting view">
                        <button aria-pressed={mapView || !room} onClick={() => setMapView(true)}>
                            <Globe />
                            {room ? "Map" : "Explore"}
                        </button>
                        <button disabled={!room} aria-pressed={!mapView} onClick={() => setMapView(false)}>
                            <LayoutGrid />
                            Video
                        </button>
                    </nav>
                </GlobalNav>
            )}
            <div
                className={
                    "call-workspace" +
                    (full
                        ? " room-active " + (mapView ? "room-map" : "room-video") + (panelShown ? " with-panel" : "")
                        : "")
                }
            >
                {!compact && hasMap && (room || !eventId) && (
                    <section aria-label="Kamooni map" className="call-map" hidden={!mapView && !!room}>
                        {mapboxKey ? (
                            <MapDisplay
                                mapboxKey={mapboxKey}
                                meetingPins={mapPins}
                                meetingFocus={mapFocus}
                                onMeetingPoint={placement?.picking ? (point) => setPlacement({ point }) : undefined}
                            />
                        ) : (
                            <p>Missing public Mapbox key.</p>
                        )}
                        {placement?.picking && (
                            <div className="pick-banner">
                                <span>Select a meeting point on the globe</span>
                                <Button variant="outline" onClick={() => setPlacement(null)}>
                                    Cancel
                                </Button>
                            </div>
                        )}
                    </section>
                )}
                <section
                    key="session"
                    className={
                        "call-sidebar" +
                        (!mapView && room && !compact ? " wide" : "") +
                        ((eventId || !hasMap) && !room ? " video-lobby" : "")
                    }
                >
                    {full && hasMap && (
                        <div className="view-switch">
                            <button aria-pressed={!compact && mapView} onClick={() => showView(true)}>
                                <Globe />
                                Map
                            </button>
                            <button aria-pressed={!compact && !mapView} onClick={() => showView(false)}>
                                <LayoutGrid />
                                Video
                            </button>
                        </div>
                    )}
                    {!compact && (
                        <div className="call-heading">
                            <div>
                                <small>
                                    {status?.active
                                        ? "Meeting in progress"
                                        : eventId
                                          ? "Kamooni video"
                                          : "Local preview"}
                                </small>
                                <h1>{eventId ? (event?.title ?? "Video meeting") : "Map meeting"}</h1>
                            </div>
                            <Button
                                variant="outline"
                                aria-label="Copy link"
                                onClick={() =>
                                    run(async () => {
                                        await navigator.clipboard.writeText((origin ?? location.origin) + meetingHref);
                                        setCopied(true);
                                        setTimeout(() => setCopied(false), 1600);
                                    })
                                }
                            >
                                {copied ? <Check /> : <Copy />}
                                {copied ? "Copied" : "Copy link"}
                            </Button>
                        </div>
                    )}
                    {(recording || transcribing) && (
                        <div className="capture-notice" role="status">
                            {[recording && "Recording", transcribing && "Transcribing"].filter(Boolean).join(" · ")}
                        </div>
                    )}
                    {!room && event && <EventSummary event={event} />}
                    {event && !compact && (
                        <Link className="back-event" href={room ? event.href : event.href + "?respond=1#event-rsvp"}>
                            {room
                                ? "← Event details"
                                : event.guest
                                  ? "Sign in to RSVP"
                                  : event.attending
                                    ? "✓ Attending · View event"
                                    : "RSVP & add to calendar"}
                        </Link>
                    )}
                    {full && (
                        <button
                            className="panel-toggle"
                            aria-pressed={panelShown}
                            aria-label={panelShown ? "Hide panel" : "Show panel"}
                            onClick={() => {
                                setPanel(undefined);
                                setPanelVisible(!panelShown);
                            }}
                        >
                            {panelShown ? <PanelRightClose /> : <UsersRound />} <span>Panel</span>
                        </button>
                    )}
                    {differentRoom && (
                        <div className="meeting-notice" role="status">
                            Leave your current call before switching rooms.{" "}
                            <Link href={meetingHref}>Return to call</Link>
                        </div>
                    )}
                    {!room && eventId && !status ? (
                        <p role="status">Loading meeting…</p>
                    ) : !room && blocked ? (
                        <div className="meeting-notice" role="status">
                            {event?.reason || status?.error || "This event is unavailable."}
                            {(status?.denied || (event?.guest && !event.guestsAllowed)) && (
                                <Link
                                    className="mt-2 block"
                                    href={"/login?redirectTo=" + encodeURIComponent(meetingHref)}
                                >
                                    Sign in to join
                                </Link>
                            )}
                        </div>
                    ) : !room ? (
                        <>
                            <p>
                                {status?.active
                                    ? "Choose how to join."
                                    : event?.guest
                                      ? "The host has not started the call yet."
                                      : "Start the call when you’re ready."}
                            </p>
                            {!eventId && (
                                <div className="test-place">
                                    <MapPin />
                                    Lighthouse Point · Fictional meeting location
                                </div>
                            )}
                            <Button
                                disabled={!ready || busy || !status || (!status.active && event?.guest)}
                                onClick={() => previewRole(status.active ? "join" : "host")}
                            >
                                <UserRound />
                                {status?.active ? "Join meeting" : event?.guest ? "Waiting for host" : "Start meeting"}
                            </Button>
                            <Button
                                variant="outline"
                                disabled={!ready || busy || !status?.enabled}
                                onClick={() => join("watch")}
                            >
                                <Eye /> Watch anonymously
                            </Button>
                            <p>
                                {status?.active && !status.enabled
                                    ? "The host has disabled anonymous viewing."
                                    : "Anonymous viewers share no profile, camera, microphone or map location."}
                            </p>
                            {siteMode && guest && <GuestNudge href={meetingHref} />}
                            {siteMode && !eventId && (
                                <Link prefetch={false} className="back-event" href="/dev/meeting/events">
                                    Plan an event
                                </Link>
                            )}
                        </>
                    ) : (
                        <>
                            {full && presenting && !mapView && (
                                <div className="screen-stage">
                                    {presenters.map((person) => (
                                        <section key={person.identity} aria-label={person.name + " is sharing"}>
                                            <Media track={person.getTrackPublication("screen_share").track} />
                                            <span>
                                                {person.isLocal ? "You are sharing" : person.name + " is sharing"}
                                            </span>
                                            {document.fullscreenEnabled && (
                                                <button
                                                    aria-label="Full screen"
                                                    onClick={(event) =>
                                                        run(() => event.currentTarget.parentElement.requestFullscreen())
                                                    }
                                                >
                                                    <Maximize />
                                                </button>
                                            )}
                                        </section>
                                    ))}
                                </div>
                            )}
                            <div className="participants" data-count={Math.min(people.length, 5)}>
                                {people.map((person) => (
                                    <Participant
                                        key={person.identity}
                                        person={person}
                                        minimized={compact && featured !== person}
                                        inspect={full ? () => inspect(person) : undefined}
                                        focus={
                                            siteMode &&
                                            mapView &&
                                            !compact &&
                                            person.attributes.profileHandle &&
                                            person.attributes.demoGlobe === "on"
                                                ? () => setFocus({ identity: person.identity })
                                                : undefined
                                        }
                                    />
                                ))}
                                {compact && (
                                    <button
                                        className="restore-call"
                                        type="button"
                                        aria-label="Back to meeting"
                                        title="Back to meeting"
                                        onClick={() => showView(mapView)}
                                    >
                                        <span>
                                            <Maximize2 /> Return to meeting
                                        </span>
                                    </button>
                                )}
                            </div>
                            {full && panelShown && (
                                <CallPanel
                                    {...{ people, profileOpen, inspect, host, status, change, busy, guest, canInvite }}
                                    href={meetingHref}
                                    close={() => setPanelVisible(false)}
                                    closeProfile={() => setPanel(undefined)}
                                />
                            )}
                            <div className={compact ? "dock-controls" : full ? "room-controls" : "contents"}>
                                {watching ? (
                                    <div className="actions watcher">
                                        <span>
                                            <Eye />
                                            {compact ? "Anonymous" : "Watching anonymously"}
                                        </span>
                                        {!compact && (
                                            <Button disabled={busy} onClick={() => previewRole("join")}>
                                                Join meeting
                                            </Button>
                                        )}
                                    </div>
                                ) : (
                                    <>
                                        <div className="actions">
                                            <Button
                                                variant="outline"
                                                disabled={busy}
                                                aria-pressed={me.isMicrophoneEnabled}
                                                aria-label={me.isMicrophoneEnabled ? "Mic on" : "Mic off"}
                                                title={me.isMicrophoneEnabled ? "Mute microphone" : "Unmute microphone"}
                                                onClick={() =>
                                                    run(() => me.setMicrophoneEnabled(!me.isMicrophoneEnabled))
                                                }
                                            >
                                                {me.isMicrophoneEnabled ? <Mic /> : <MicOff />}
                                                {!compact && (me.isMicrophoneEnabled ? "Mic on" : "Mic off")}
                                            </Button>
                                            <Button
                                                variant="outline"
                                                disabled={busy}
                                                aria-pressed={me.isCameraEnabled}
                                                aria-label={me.isCameraEnabled ? "Camera on" : "Camera off"}
                                                title={me.isCameraEnabled ? "Turn off camera" : "Turn on camera"}
                                                onClick={() => run(() => me.setCameraEnabled(!me.isCameraEnabled))}
                                            >
                                                {me.isCameraEnabled ? <Video /> : <VideoOff />}
                                                {!compact && (me.isCameraEnabled ? "Camera on" : "Camera off")}
                                            </Button>
                                        </div>
                                        {eventId && !compact && navigator.mediaDevices?.getDisplayMedia && (
                                            <Button
                                                variant="outline"
                                                aria-pressed={me.isScreenShareEnabled}
                                                aria-label={me.isScreenShareEnabled ? "Stop sharing" : "Share screen"}
                                                disabled={busy}
                                                title={me.isScreenShareEnabled ? "Stop sharing" : "Share screen"}
                                                onClick={() =>
                                                    run(async () => {
                                                        try {
                                                            await me.setScreenShareEnabled(!me.isScreenShareEnabled, {
                                                                audio: true,
                                                            });
                                                        } catch (error) {
                                                            if (error.name !== "NotAllowedError")
                                                                throw Error(
                                                                    "Screen sharing failed. Try another tab or window.",
                                                                );
                                                        }
                                                    })
                                                }
                                            >
                                                {me.isScreenShareEnabled ? <MonitorOff /> : <MonitorUp />}
                                                {me.isScreenShareEnabled ? "Stop sharing" : "Share screen"}
                                            </Button>
                                        )}
                                        {host && eventId && <HostTools {...{ session, compact, apiPath, refresh }} />}
                                        {!compact && hasMap && (
                                            <>
                                                <Button
                                                    className="pin-action"
                                                    variant="outline"
                                                    disabled={busy}
                                                    aria-pressed={pinned}
                                                    aria-label={pinned ? "Hide from map" : "Show on map"}
                                                    title={pinned ? "Hide from map" : "Show on map"}
                                                    onClick={togglePin}
                                                >
                                                    {pinned ? <MapPinOff /> : <MapPin />}
                                                    {pinned ? "Hide from map" : "Show on map"}
                                                </Button>
                                                <p hidden={full}>
                                                    {me.attributes.profileHandle
                                                        ? pinned
                                                            ? site(me)?.name
                                                            : "Choose which location to share"
                                                        : "Fictional test location · " + site(me).name}
                                                </p>
                                            </>
                                        )}
                                    </>
                                )}
                                {!room.canPlaybackAudio && (
                                    <Button onClick={() => run(() => room.startAudio())}>Play audio</Button>
                                )}
                                <div className="actions">
                                    {!compact && (
                                        <span>
                                            <Eye />
                                            {status?.range ?? "Fewer than 5 anonymous viewers"}
                                        </span>
                                    )}
                                    <Button className="hangup" disabled={busy} onClick={() => run(leave)}>
                                        <PhoneOff /> Leave
                                    </Button>
                                </div>
                            </div>
                            {host && !siteMode && (
                                <Button
                                    role="switch"
                                    aria-checked={!!status?.enabled}
                                    variant="ghost"
                                    disabled={!status || busy}
                                    onClick={() => change(status.enabled ? "close" : "open")}
                                >
                                    Anonymous viewing {status?.enabled ? "on" : "off"}
                                    <b />
                                </Button>
                            )}
                        </>
                    )}
                    {error && <p role="alert">{error}</p>}
                </section>
            </div>
            <Dialog
                open={!!placement && !placement.picking}
                onOpenChange={(open) => {
                    if (!open) setPlacement(null);
                }}
            >
                <DialogContent>
                    <DialogTitle>{placement?.point ? "Share this location?" : "Choose a meeting location"}</DialogTitle>
                    <DialogDescription>
                        {placement?.point
                            ? "Meeting point (" +
                              placement.point.lat.toFixed(2) +
                              ", " +
                              placement.point.lng.toFixed(2) +
                              "). "
                            : placement?.available
                              ? "Use your public profile location or select another point. "
                              : "Choose a point on the globe for this meeting. "}
                        Everyone in the meeting can see this location, including anonymous viewers. Your profile stays
                        unchanged.
                    </DialogDescription>
                    {placement?.available && (
                        <Button onClick={() => change("pin", "profile")}>Share my public profile location</Button>
                    )}
                    {placement?.point && (
                        <Button onClick={() => change("pin", placement.point.lng + "," + placement.point.lat)}>
                            Share selected location
                        </Button>
                    )}
                    <Button
                        variant={placement?.available || placement?.point ? "outline" : "default"}
                        onClick={() => setPlacement({ picking: true })}
                    >
                        Choose a point on the globe
                    </Button>
                    <Button variant="outline" onClick={() => setPlacement(null)}>
                        Cancel
                    </Button>
                </DialogContent>
            </Dialog>
            <Dialog open={discover && !room && !!status?.active} onOpenChange={setDiscover}>
                <DialogContent>
                    <DialogTitle>Map meeting in progress</DialogTitle>
                    <DialogDescription>
                        {event?.title ?? "Lighthouse Point · Fictional meeting location"}. Choose how to join when
                        you’re ready.
                    </DialogDescription>
                    <Button disabled={!ready || busy || !status?.enabled} onClick={() => join("watch")}>
                        Watch anonymously
                    </Button>
                    <Button
                        variant="outline"
                        disabled={!ready || busy}
                        onClick={() => {
                            setDiscover(false);
                            previewRole("join");
                        }}
                    >
                        Join meeting
                    </Button>
                </DialogContent>
            </Dialog>
            <Dialog
                open={!!preview && (!siteMode || preview.eventId === eventId) && !blocked}
                onOpenChange={(open) => {
                    if (!busy && !open) setPreview(null);
                }}
            >
                <DialogContent>
                    <DialogTitle>
                        Joining as {preview?.guest && alias.trim() ? alias.trim() + " · Guest" : preview?.profile.name}
                        {preview?.role === "host" ? " · Host" : ""}
                    </DialogTitle>
                    {preview?.profile && (
                        <div className="identity-preview">
                            <CirclePicture size="68px" circle={avatar(preview.profile.name, preview.profile.picture)} />
                            <div>
                                <strong>{preview.profile.name}</strong>
                                <p>{preview.profile.handle ? "Your Kamooni profile" : "Guest profile"}</p>
                            </div>
                        </div>
                    )}
                    <DialogDescription>
                        {preview?.profile.handle
                            ? "Your name, photo and profile link will be visible to everyone, including anonymous viewers. "
                            : "You’re joining as a guest. "}
                        Your microphone, camera and map location start off.
                        {(recording || transcribing) &&
                            " The host is " +
                                [recording && "recording", transcribing && "transcribing"]
                                    .filter(Boolean)
                                    .join(" and ") +
                                " this call."}
                        {preview?.role === "host"
                            ? " Anonymous viewing starts enabled. Leaving ends the call for everyone."
                            : ""}
                    </DialogDescription>
                    {preview?.guest && (
                        <label className="grid gap-1 text-sm font-medium">
                            Guest name (optional)
                            <input
                                className="rounded-lg border p-2"
                                maxLength={28}
                                autoComplete="off"
                                placeholder="Guest"
                                value={alias}
                                onChange={(e) => setAlias(e.target.value)}
                            />
                        </label>
                    )}
                    <Button disabled={busy} onClick={() => join(preview.role)}>
                        {preview?.role === "host" ? "Start as host" : "Confirm and join"}
                    </Button>
                    <Button variant="outline" disabled={busy} onClick={() => setPreview(null)}>
                        Cancel
                    </Button>
                </DialogContent>
            </Dialog>
            <Dialog
                open={!!selected}
                onOpenChange={(open) => {
                    if (!open) setProfile(null);
                }}
            >
                {selected && (
                    <DialogContent>
                        <CirclePicture circle={{ name: selected.name, circleType: "user" }} size="64px" />
                        <DialogTitle>
                            {selected.name} · {selected.name === "Alex" ? "Host" : "Participant"}
                        </DialogTitle>
                        <DialogDescription>Test profile · Fictional test location</DialogDescription>
                        <div className="flex items-center gap-2">
                            <MapPin size={18} />
                            {site(selected).name}
                        </div>
                    </DialogContent>
                )}
            </Dialog>
        </section>
    );
}
