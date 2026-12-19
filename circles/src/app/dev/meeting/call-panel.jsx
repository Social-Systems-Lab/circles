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
    const date = new Intl.DateTimeFormat("sv-SE", {
        dateStyle: "full",
        ...(event.allDay ? { timeZone: "UTC" } : { timeStyle: "short" }),
    });
    const time = new Intl.DateTimeFormat("sv-SE", { timeStyle: "short" });
    return (
        <div className="event-brief">
            {event.cover && <Image unoptimized width={720} height={360} alt="Eventets omslagsbild" src={event.cover} />}
            <div className="brief-meta">
                <CalendarDays />
                <span>
                    {date.format(event.starts)}
                    {event.allDay
                        ? " · Heldag"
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
                {event.hybrid ? "På plats och via video" : "Videomöte i Kamooni"}
            </div>
            {event.description && <p>{event.description}</p>}
        </div>
    );
}

export function GuestNudge({ href, inCall = false }) {
    return (
        <div className="guest-nudge">
            <strong>{inCall ? "Spara kontakten efter mötet" : "Du kan delta utan konto"}</strong>
            <span>Med en profil kan du följa arrangörer och spara event.</span>
            <div>
                <Link
                    prefetch={false}
                    target={inCall ? "_blank" : undefined}
                    rel="noopener"
                    href={"/signup?redirectTo=" + encodeURIComponent(href)}
                >
                    Skapa konto{inCall ? " ↗" : ""}
                </Link>
                {!inCall && (
                    <Link prefetch={false} href={"/login?redirectTo=" + encodeURIComponent(href)}>
                        Logga in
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
        <aside className="room-panel" aria-label="Mötespanel">
            <div className="room-tabs">
                {profileOpen ? (
                    <button onClick={closeProfile}>← Tillbaka</button>
                ) : (
                    <>
                        <button aria-pressed={tab === "people"} onClick={() => setTab("people")}>
                            <UsersRound />
                            Deltagare
                        </button>
                        <button aria-pressed={tab === "info"} onClick={() => setTab("info")}>
                            <Info />
                            Om mötet
                        </button>
                    </>
                )}
                <button
                    aria-label={profileOpen ? "Stäng profil" : "Stäng mötespanel"}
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
                            <h2>Med i samtalet</h2>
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
                                                {person.isLocal ? " (du)" : ""}
                                            </strong>
                                            <small>{speaking ? "Talar" : isHost ? "Värd" : "Deltagare"}</small>
                                        </span>
                                        {speaking ? <AudioLines /> : person.isMicrophoneEnabled ? <Mic /> : <MicOff />}
                                        <ChevronRight />
                                    </button>
                                );
                            })}
                        </>
                    ) : (
                        <>
                            <h2>{event?.title || "Kartmöte"}</h2>
                            {event ? (
                                <EventSummary event={event} />
                            ) : (
                                <p>
                                    Växla mellan globen och videovyn. Bara de som själva väljer en plats får en markör i
                                    mötet.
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
                                Anonym visning {status?.enabled ? "på" : "av"}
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
                                    <Radio /> Bjud in via min profil
                                    <b />
                                </button>
                                <p>
                                    Alla kan se mötet på din profil och på din befintliga kartnål tills du stänger av
                                    eller lämnar. Ingen kamerabild delas där.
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
