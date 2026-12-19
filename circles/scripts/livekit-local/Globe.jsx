import { useEffect, useMemo, useRef, useState } from "react";
import { geoDistance, geoGraticule10, geoOrthographic, geoPath } from "d3-geo";
import { feature } from "topojson-client";
import atlas from "world-atlas/land-110m.json";
import { AudioLines, LocateFixed, MapPin, Minus, Move, Plus, X } from "lucide-react";

const land = feature(atlas, atlas.objects.land);
const grid = geoGraticule10();
const initial = { lon: -22, lat: 24, zoom: 1 };
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

// Decorative points on the illustration, never read from a device or user profile.
export function testSite(person) {
    return person.name === "Alex" ? { name: "Solgläntan", point: [-68, 40] } : { name: "Månbukten", point: [17, 12] };
}

function Planet({ projection }) {
    const ref = useRef(null);
    useEffect(() => {
        const canvas = ref.current;
        const ctx = canvas.getContext("2d");
        ctx.setTransform(2, 0, 0, 2, 0, 0);
        ctx.clearRect(0, 0, 600, 600);
        const path = geoPath(projection, ctx);
        const radius = projection.scale();
        const sphere = { type: "Sphere" };
        function draw(shape, fill, line, width) {
            ctx.beginPath();
            path(shape);
            if (fill) {
                ctx.fillStyle = fill;
                ctx.fill();
            }
            if (line) {
                ctx.strokeStyle = line;
                ctx.lineWidth = width;
                ctx.stroke();
            }
        }
        const ocean = ctx.createRadialGradient(220, 162, 20, 300, 300, radius + 8);
        ocean.addColorStop(0, "#258e93");
        ocean.addColorStop(0.8, "#135966");
        ocean.addColorStop(1, "#207177");
        const leaves = ctx.createLinearGradient(180, 60, 430, 530);
        leaves.addColorStop(0, "#e3edaf");
        leaves.addColorStop(0.45, "#9edaa8");
        leaves.addColorStop(1, "#56b397");
        ctx.save();
        ctx.shadowBlur = 44;
        ctx.shadowColor = "#51e4c995";
        draw(sphere, ocean);
        ctx.shadowBlur = 0;
        draw(grid, null, "#abebdd38", 0.8);
        draw(land, leaves, "#d4f5c59c", 0.7);
        const shade = ctx.createRadialGradient(
            300 - radius * 0.25,
            300 - radius * 0.26,
            radius * 0.32,
            300,
            300,
            radius,
        );
        shade.addColorStop(0, "#ffffff08");
        shade.addColorStop(0.65, "#03282c15");
        shade.addColorStop(0.96, "#031e2aa8");
        shade.addColorStop(1, "#7adccd69");
        draw(sphere, shade, "#adf4debd", 1.6);
        ctx.restore();
    }, [projection]);
    return <canvas aria-hidden="true" ref={ref} width="1200" height="1200" />;
}

export default function Globe({ people, Portrait }) {
    const [view, setView] = useState(initial);
    const [selected, select] = useState(null);
    const drag = useRef(null);
    const pinned = people.filter((p) => p.attributes.demoGlobe === "on" && !p.permissions?.hidden);
    const profile = pinned.find((p) => p.identity === selected);
    useEffect(() => {
        if (!profile) select(null);
    }, [profile]);
    const projection = useMemo(
        () =>
            geoOrthographic()
                .translate([300, 300])
                .scale(252 * view.zoom)
                .rotate([-view.lon, -view.lat])
                .precision(0.4),
        [view],
    );
    function rotate(from, dx, dy) {
        setView({ ...from, lon: from.lon - dx, lat: clamp(from.lat + dy, -89, 89) });
    }
    function zoom(delta) {
        setView((v) => ({ ...v, zoom: clamp(v.zoom + delta, 1, 2.25) }));
    }
    function keyboard(event) {
        const moves = { ArrowLeft: [15, 0], ArrowRight: [-15, 0], ArrowUp: [0, 12], ArrowDown: [0, -12] };
        if (moves[event.key]) {
            event.preventDefault();
            rotate(view, ...moves[event.key]);
        }
        if (event.key === "Home") setView(initial);
    }
    return (
        <section
            className="space"
            aria-label="Mötesglob"
            onKeyDown={(e) => {
                if (e.key === "Escape") select(null);
            }}
        >
            <div className="sky" aria-hidden="true">
                {Array.from({ length: 94 }, (_, i) => (
                    <i
                        key={i}
                        style={{
                            left: ((i * 17.27) % 100) + "%",
                            top: ((i * i * 3.86) % 100) + "%",
                            opacity: 0.2 + (i % 6) / 10,
                        }}
                    />
                ))}
            </div>
            <div className="world">
                <div className="orbit" />
                <Planet projection={projection} />
                <div
                    className="drag"
                    role="group"
                    tabIndex={0}
                    aria-label="Vrid globen med piltangenterna eller dra. Home återställer vyn."
                    onKeyDown={keyboard}
                    onPointerDown={(event) => {
                        select(null);
                        event.currentTarget.setPointerCapture(event.pointerId);
                        drag.current = { view, x: event.clientX, y: event.clientY };
                    }}
                    onPointerMove={(event) => {
                        if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                        const scale = 155 / event.currentTarget.clientWidth / view.zoom;
                        rotate(
                            drag.current.view,
                            (event.clientX - drag.current.x) * scale,
                            (event.clientY - drag.current.y) * scale,
                        );
                    }}
                    onLostPointerCapture={() => (drag.current = null)}
                />
                {pinned.map((person) => {
                    const site = testSite(person);
                    if (geoDistance([view.lon, view.lat], site.point) > Math.PI / 2) return null;
                    const [x, y] = projection(site.point);
                    const speaking = person.isSpeaking && person.isMicrophoneEnabled;
                    return (
                        <div
                            key={person.identity}
                            className={"anchor" + (speaking ? " talking" : "") + (y < 154 ? " south" : "")}
                            style={{ left: x / 6 + "%", top: y / 6 + "%" }}
                        >
                            <button
                                className="pin"
                                aria-label={"Visa profil för " + person.name}
                                aria-expanded={selected === person.identity}
                                onClick={() => select(person.identity === selected ? null : person.identity)}
                            >
                                <span className="face">
                                    <Portrait person={person} />
                                </span>
                                <span className="pin-label">
                                    {speaking && <AudioLines />}
                                    {person.name}
                                </span>
                            </button>
                        </div>
                    );
                })}
            </div>
            <span className="drag-hint">
                <Move /> Dra för att rotera
            </span>
            <div className="navigation">
                <button aria-label="Zooma in" disabled={view.zoom >= 2.25} onClick={() => zoom(0.25)}>
                    <Plus />
                </button>
                <button aria-label="Zooma ut" disabled={view.zoom <= 1} onClick={() => zoom(-0.25)}>
                    <Minus />
                </button>
                <button aria-label="Återställ globen" title="Återställ globen" onClick={() => setView(initial)}>
                    <LocateFixed />
                </button>
            </div>
            {!pinned.length && <span className="empty-globe">Inga profiler visas på globen ännu</span>}
            {profile && (
                <aside className="profile" aria-label="Testprofil">
                    <button aria-label="Stäng profil" onClick={() => select(null)}>
                        <X />
                    </button>
                    <small>Testprofil</small>
                    <h2>
                        {profile.name}
                        {profile.isLocal ? " (du)" : ""}
                    </h2>
                    <span>{profile.name === "Alex" ? "Värd" : "Deltagare"}</span>
                    <p>
                        <MapPin />
                        {testSite(profile).name}
                    </p>
                    <span>Fiktiv testort</span>
                </aside>
            )}
        </section>
    );
}
