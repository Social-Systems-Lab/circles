import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { prepareRoom, post, connect, Track } from "./call";
import {
    Mic,
    MicOff,
    Video,
    VideoOff,
    Copy,
    Check,
    Eye,
    ArrowRight,
    PhoneOff,
    Volume2,
    AudioLines,
    UserRound,
    LockKeyhole,
    ShieldCheck,
    Earth,
    LayoutGrid,
    MapPin,
    MapPinOff,
} from "lucide-react";
import Landscape from "./Landscape";
import Globe, { testSite } from "./Globe";

function Media({ track }) {
    const element = useRef(null);
    useEffect(() => {
        const node = element.current;
        track.attach(node);
        return () => {
            track.detach(node);
        };
    }, [track]);
    return track.kind === "video" ? (
        <video ref={element} muted autoPlay playsInline />
    ) : (
        <audio ref={element} autoPlay />
    );
}

function Avatar({ name }) {
    return <span className={"avatar " + (name === "Kim" ? "kim" : "")}>{name[0]}</span>;
}

function Portrait({ person }) {
    const camera = person.getTrackPublication(Track.Source.Camera);
    return camera?.track && !camera.isMuted ? <Media track={camera.track} /> : <Avatar name={person.name} />;
}

function Tile({ person }) {
    const mic = person.getTrackPublication(Track.Source.Microphone);
    const talking = person.isSpeaking && person.isMicrophoneEnabled;
    return (
        <section className={"tile" + (talking ? " speaking" : "")}>
            <Portrait person={person} />
            {!person.isLocal && mic?.track && <Media track={mic.track} />}
            <span className="badge">
                {talking ? <AudioLines /> : person.isMicrophoneEnabled ? <Mic /> : <MicOff />}
                {person.name}
                {person.isLocal ? " (du)" : ""}
                {person.name === "Alex" && " · Värd"}
            </span>
        </section>
    );
}

function Preview({ host, confirm, cancel, busy }) {
    const ref = useRef(null);
    const name = host ? "Alex" : "Kim";
    useEffect(() => {
        ref.current.showModal();
    }, []);
    return (
        <dialog
            ref={ref}
            onCancel={(event) => {
                event.preventDefault();
                if (!busy) cancel();
            }}
        >
            <Avatar name={name} />
            <h2>
                Syns som {name}
                {host && " · Värd"}
            </h2>
            <p>Det här är testprofilen som visas för alla i rummet när du bekräftar.</p>
            <div className="off">
                <VideoOff /> Kamera av <MicOff /> Mikrofon av
            </div>
            {host && <p>Anonym visning är på när rummet öppnas. Du kan stänga av den när som helst.</p>}
            <button disabled={busy} onClick={confirm}>
                {busy ? "Ansluter…" : host ? "Starta som värd" : "Bekräfta och delta"}
            </button>
            <button disabled={busy} className="plain" onClick={cancel}>
                Avbryt
            </button>
        </dialog>
    );
}

function App() {
    const [status, setStatus] = useState(null);
    const [session, setSession] = useState(null);
    const [preview, setPreview] = useState(null);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState("");
    const [copied, setCopied] = useState(false);
    const [showGlobe, setShowGlobe] = useState(false);
    const [, redraw] = useState(0);
    const current = useRef(null);
    const room = session?.room;
    const watching = session?.role === "watch";
    const hosting = session?.role === "host";
    const me = room?.localParticipant;
    const pinned = me?.attributes.demoGlobe === "on";

    async function refresh() {
        try {
            const response = await fetch("/status");
            setStatus(await response.json());
        } catch {
            setStatus(null);
        }
    }
    useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 2000);
        return () => clearInterval(timer);
    }, []);
    async function action(run) {
        setBusy(true);
        setNotice("");
        try {
            await run();
        } catch (error) {
            setNotice(error.message);
        } finally {
            setBusy(false);
        }
    }
    async function leave() {
        const previous = current.current;
        current.current = null;
        setSession(null);
        setPreview(null);
        await previous?.disconnect();
        await refresh();
    }
    function enter(role) {
        action(async () => {
            const next = prepareRoom(
                () => redraw((value) => value + 1),
                (closed) => {
                    if (current.current !== closed) return;
                    current.current = null;
                    setSession(null);
                    setPreview(null);
                    setNotice("Anslutningen till rummet avslutades.");
                    refresh();
                },
            );
            try {
                const { id, control } = await post(role);
                if (current.current) await leave();
                current.current = next;
                await connect(next, id);
                if (current.current === next) setSession({ room: next, role, control });
            } catch (error) {
                if (current.current === next) await leave();
                throw Error(error.message.startsWith("could not") ? "Kunde inte ansluta. Försök igen." : error.message);
            } finally {
                setPreview(null);
                await refresh();
            }
        });
    }
    function toggleDevice(camera) {
        action(async () => {
            try {
                if (camera) await me.setCameraEnabled(!me.isCameraEnabled);
                else await me.setMicrophoneEnabled(!me.isMicrophoneEnabled);
            } catch {
                throw Error(
                    "Kontrollera att " +
                        (camera ? "kameran" : "mikrofonen") +
                        " är tillgänglig och tillåten i webbläsaren.",
                );
            }
        });
    }
    const people = room
        ? [...(watching ? [] : [me]), ...room.remoteParticipants.values()].filter((p) => !p.permissions?.hidden)
        : [];
    const count = status?.range ?? "Färre än 5 anonyma tittare";
    return (
        <>
            <header>
                <div className="wrap">
                    <img src="/kamooni.png" alt="Kamooni" />
                    <span>
                        <LockKeyhole /> Lokalt test
                    </span>
                </div>
            </header>
            <main className={room ? "wrap meeting" : "wrap"}>
                <div className="title">
                    <div>
                        <small>
                            <i className={status?.active ? "live" : ""} />
                            {status?.active ? "Möte pågår" : "Lokalt videomöte"}
                        </small>
                        <h1>Samtalsrummet</h1>
                    </div>
                    {room && (
                        <div className="views" role="group" aria-label="Välj mötesvy">
                            <button aria-pressed={!showGlobe} onClick={() => setShowGlobe(false)}>
                                <LayoutGrid /> Video
                            </button>
                            <button aria-pressed={showGlobe} onClick={() => setShowGlobe(true)}>
                                <Earth /> Glob
                            </button>
                        </div>
                    )}
                    <button
                        className="secondary"
                        onClick={async () => {
                            try {
                                await navigator.clipboard.writeText(location.href);
                                setCopied(true);
                                setTimeout(() => setCopied(false), 2200);
                            } catch {
                                setNotice("Kopiera länken i adressfältet.");
                            }
                        }}
                    >
                        {copied ? <Check /> : <Copy />}
                        {copied ? "Länken kopierad" : "Kopiera länk"}
                    </button>
                </div>
                {!room ? (
                    <>
                        <section className="lobby">
                            <Landscape />
                            <div className="choices">
                                <h2>Hur vill du vara med?</h2>
                                <p>
                                    {status?.active
                                        ? status.enabled
                                            ? "Delta med en synlig testprofil eller titta utan att synas."
                                            : "Delta med en synlig testprofil."
                                        : "Starta mötet här och öppna samma länk i ett annat fönster."}
                                </p>
                                <button
                                    disabled={busy || !status}
                                    onClick={() => setPreview(status.active ? "join" : "host")}
                                >
                                    <UserRound />
                                    {status?.active ? "Delta" : "Var värd"}
                                    <ArrowRight className="end" />
                                </button>
                                <button
                                    className="secondary"
                                    disabled={busy || !status?.enabled}
                                    onClick={() => enter("watch")}
                                >
                                    <Eye /> Titta anonymt
                                </button>
                                <p className="hint">
                                    {!status
                                        ? "Söker lokal server…"
                                        : !status.active
                                          ? "Anonym visning blir tillgänglig när värden startar."
                                          : status.enabled
                                            ? "Som tittare delar du ingen profil, kamera eller mikrofon."
                                            : "Värden har stängt av anonym visning."}
                                </p>
                            </div>
                        </section>
                        <p className="foot">
                            <ShieldCheck /> Endast på den här datorn. Inget konto behövs.
                        </p>
                    </>
                ) : (
                    <>
                        <div className={showGlobe ? "atlas" : "cinema"}>
                            {showGlobe && <Globe people={people} Portrait={Portrait} />}
                            <div className="filmstrip">
                                <div className={"stage" + (people.length > 1 ? " group" : "")}>
                                    {people.map((person) => (
                                        <Tile key={person.identity} person={person} />
                                    ))}
                                    {!people.length && <span>Väntar på bild och ljud…</span>}
                                </div>
                                {!watching && (showGlobe || pinned) && (
                                    <div className="sharing">
                                        <span>Fiktiv testort · {testSite(me).name}</span>
                                        <button
                                            disabled={busy}
                                            aria-pressed={pinned}
                                            onClick={() =>
                                                action(() => post(pinned ? "unpin" : "pin", session.control))
                                            }
                                        >
                                            {pinned ? (
                                                <>
                                                    <MapPinOff /> Dölj mig på globen
                                                </>
                                            ) : (
                                                <>
                                                    <MapPin /> Visa mig på globen
                                                </>
                                            )}
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                        <div className="controls">
                            {watching ? (
                                <>
                                    <span>
                                        <Eye /> Du tittar anonymt
                                    </span>
                                    <button disabled={busy} onClick={() => setPreview("join")}>
                                        <UserRound /> Delta
                                    </button>
                                </>
                            ) : (
                                <>
                                    <button
                                        className="secondary"
                                        disabled={busy}
                                        aria-pressed={me.isMicrophoneEnabled}
                                        onClick={() => toggleDevice(false)}
                                    >
                                        {me.isMicrophoneEnabled ? <Mic /> : <MicOff />} Mikrofon{" "}
                                        {me.isMicrophoneEnabled ? "på" : "av"}
                                    </button>
                                    <button
                                        className="secondary"
                                        disabled={busy}
                                        aria-pressed={me.isCameraEnabled}
                                        onClick={() => toggleDevice(true)}
                                    >
                                        {me.isCameraEnabled ? <Video /> : <VideoOff />} Kamera{" "}
                                        {me.isCameraEnabled ? "på" : "av"}
                                    </button>
                                </>
                            )}
                            <button className="leave" disabled={busy} onClick={() => action(leave)}>
                                <PhoneOff /> Lämna
                            </button>
                        </div>
                        {!room.canPlaybackAudio && (
                            <button onClick={() => action(() => room.startAudio())}>
                                <Volume2 /> Spela upp ljud
                            </button>
                        )}
                        <div className="status">
                            <span>
                                <Eye />
                                {count}
                            </span>
                            {hosting && (
                                <button
                                    className="switch"
                                    role="switch"
                                    aria-checked={!!status?.enabled}
                                    disabled={busy || !status}
                                    onClick={() =>
                                        action(async () => {
                                            await post(status.enabled ? "close" : "open", session.control);
                                            await refresh();
                                        })
                                    }
                                >
                                    Anonym visning {status?.enabled ? "på" : "av"}
                                    <b />
                                </button>
                            )}
                        </div>
                        {hosting && <p className="hint">När du lämnar som värd avslutas mötet för alla.</p>}
                    </>
                )}
                {notice && <p role="alert">{notice}</p>}
            </main>
            {preview && (
                <Preview
                    host={preview === "host"}
                    busy={busy}
                    cancel={() => setPreview(null)}
                    confirm={() => enter(preview)}
                />
            )}
        </>
    );
}
createRoot(document.getElementById("root")).render(<App />);
