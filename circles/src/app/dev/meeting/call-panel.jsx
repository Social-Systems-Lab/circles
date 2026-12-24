"use client";
import { useState } from "react";
import Link from "next/link";
import Image from "next/image";
import {
    UsersRound,
    Info,
    AudioLines,
    Mic,
    MicOff,
    Radio,
    CalendarDays,
    MapPin,
    X,
    ChevronRight,
    Video,
    CircleUserRound,
} from "lucide-react";
import { CirclePicture } from "@/components/modules/circles/circle-picture";
import ContentPreview from "@/components/layout/content-preview";

export function EventSummary({ event }) {
    if (!event) return null;
    const date = new Intl.DateTimeFormat("en-GB", {
        dateStyle: "full",
        ...(event.allDay ? { timeZone: "UTC" } : { timeStyle: "short" }),
    });
    const time = new Intl.DateTimeFormat("en-GB", { timeStyle: "short" });
    return (
        <div className="event-brief">
            {event.cover && <Image unoptimized width={720} height={360} alt="Event cover" src={event.cover} />}
            <div className="brief-meta">
                <CalendarDays />
                <span>
                    {date.format(event.starts)}
                    {event.allDay
                        ? " · All day"
                        : event.ends > event.starts
                          ? " – " +
                            (new Date(event.ends).toDateString() === new Date(event.starts).toDateString()
                                ? time
                                : date
                            ).format(event.ends)
                          : ""}
                </span>
            </div>
            {event.organizer && (
                <div className="brief-meta">
                    <CircleUserRound />
                    <span>{event.organizer}</span>
                </div>
            )}
            <div className="brief-meta">
                {event.hybrid ? <MapPin /> : <Video />}
                {event.hybrid ? "In person and online" : "Kamooni video meeting"}
            </div>
            {event.description && <p>{event.description}</p>}
        </div>
    );
}

export function GuestNudge({ href, inCall = false }) {
    return (
        <div className="guest-nudge">
            <strong>{inCall ? "Stay in touch after the meeting" : "You can join without an account"}</strong>
            <span>Create a profile to follow hosts and save events.</span>
            <div>
                <Link
                    prefetch={false}
                    target={inCall ? "_blank" : undefined}
                    rel="noopener"
                    href={"/signup?redirectTo=" + encodeURIComponent(href)}
                >
                    Create account{inCall ? " ↗" : ""}
                </Link>
                {!inCall && (
                    <Link prefetch={false} href={"/login?redirectTo=" + encodeURIComponent(href)}>
                        Sign in
                    </Link>
                )}
            </div>
        </div>
    );
}

export default function CallPanel({
    people,
    profileOpen,
    closeProfile,
    inspect,
    host,
    status,
    change,
    busy,
    guest,
    href,
    canInvite,
    close,
}) {
    const [tab, setTab] = useState("people");
    const event = status?.event;
    return (
        <aside className="room-panel" aria-label="Meeting panel">
            <div className="room-tabs">
                {profileOpen ? (
                    <button onClick={closeProfile}>← Back</button>
                ) : (
                    <>
                        <button aria-pressed={tab === "people"} onClick={() => setTab("people")}>
                            <UsersRound />
                            Participants
                        </button>
                        <button aria-pressed={tab === "info"} onClick={() => setTab("info")}>
                            <Info />
                            About
                        </button>
                    </>
                )}
                <button
                    aria-label={profileOpen ? "Close profile" : "Close meeting panel"}
                    onClick={profileOpen ? closeProfile : close}
                >
                    <X />
                </button>
            </div>
            {profileOpen ? (
                <div data-meeting-preview="true" className="room-profile">
                    <ContentPreview />
                </div>
            ) : (
                <div className="room-body">
                    {tab === "people" ? (
                        <>
                            <h2>In the call</h2>
                            {people.map((person) => {
                                const speaking = person.isSpeaking && person.isMicrophoneEnabled;
                                const picture = person.attributes.profilePicture;
                                const isHost = person.attributes.meetingRole === "host";
                                return (
                                    <button
                                        className={"room-member" + (speaking ? " talking" : "")}
                                        key={person.identity}
                                        onClick={() => inspect(person)}
                                    >
                                        <CirclePicture
                                            size="40px"
                                            circle={{
                                                name: person.name,
                                                circleType: "user",
                                                picture: picture ? { url: picture } : undefined,
                                            }}
                                        />
                                        <span>
                                            <strong>
                                                {person.name}
                                                {person.isLocal ? " (you)" : ""}
                                            </strong>
                                            <small>{speaking ? "Speaking" : isHost ? "Host" : "Participant"}</small>
                                        </span>
                                        {speaking ? <AudioLines /> : person.isMicrophoneEnabled ? <Mic /> : <MicOff />}
                                        <ChevronRight />
                                    </button>
                                );
                            })}
                        </>
                    ) : (
                        <>
                            <h2>{event?.title || "Map meeting"}</h2>
                            {event ? (
                                <EventSummary event={event} />
                            ) : (
                                <p>
                                    Switch between map and video. Only people who choose a location appear on the map.
                                </p>
                            )}
                        </>
                    )}
                    <div className="room-options">
                        {host && (
                            <button
                                role="switch"
                                aria-checked={!!status?.enabled}
                                disabled={!status || busy}
                                onClick={() => change(status.enabled ? "close" : "open")}
                            >
                                Anonymous viewing {status?.enabled ? "on" : "off"}
                                <b />
                            </button>
                        )}
                        {canInvite && (
                            <div className="room-share">
                                <button
                                    role="switch"
                                    aria-checked={!!status?.inviting}
                                    disabled={busy}
                                    onClick={() => change(status.inviting ? "unshare-meeting" : "share-meeting")}
                                >
                                    <Radio /> Invite via my profile
                                    <b />
                                </button>
                                <p>
                                    Everyone can see the invitation on your profile and existing map pin until you
                                    disable it or leave. Your camera stays private there.
                                </p>
                            </div>
                        )}
                        {guest && <GuestNudge inCall href={href} />}
                    </div>
                </div>
            )}
        </aside>
    );
}
