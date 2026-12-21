"use client";

import { Clock3, MapPin, Presentation, Video } from "lucide-react";
import { Input } from "@/components/ui/input";
import { openingMessage, type AttendanceMode, type VideoProvider } from "./event-attendance";
import styles from "./event-attendance.module.css";

const modes = [
    { id: "place", label: "På plats", Icon: MapPin },
    { id: "video", label: "Videomöte", Icon: Video },
    { id: "hybrid", label: "På plats och via video", Icon: Presentation },
] as const;

type Props = {
    mode: AttendanceMode;
    onMode: (mode: AttendanceMode) => void;
    provider: VideoProvider;
    onProvider: (provider: VideoProvider) => void;
    url: string;
    onUrl: (url: string) => void;
    startDate: string;
    startTime: string;
    allDay: boolean;
    recurring: boolean;
    hasSavedPlace: boolean;
    children: React.ReactNode;
};

export default function EventAttendanceOptions({
    mode,
    onMode,
    provider,
    onProvider,
    url,
    onUrl,
    startDate,
    startTime,
    allDay,
    recurring,
    hasSavedPlace,
    children,
}: Props) {
    return (
        <div className={styles.panel} data-event-attendance="">
            <fieldset>
                <legend>Hur kan man delta?</legend>
                <div className={styles.modes}>
                    {modes.map(({ id, label, Icon }) => (
                        <label className={styles.mode} key={id}>
                            <input
                                type="radio"
                                name="attendance"
                                value={id}
                                checked={mode === id}
                                onChange={() => onMode(id)}
                            />
                            <Icon aria-hidden="true" />
                            {label}
                        </label>
                    ))}
                </div>
            </fieldset>
            {mode !== "place" && (
                <div className={styles.section}>
                    <fieldset>
                        <legend>Var hålls videomötet?</legend>
                        <label className={styles.provider}>
                            <input
                                type="radio"
                                name="provider"
                                value="kamooni"
                                checked={provider === "kamooni"}
                                aria-label="I Kamooni"
                                onChange={() => onProvider("kamooni")}
                            />
                            <span>
                                <strong>I Kamooni</strong>
                                <span className={styles.hint}>
                                    {recurring
                                        ? "Kamooni skapar ett eget videorum för varje tillfälle."
                                        : "Kamooni skapar ett videorum åt dig."}{" "}
                                    Deltagarna ansluter från eventsidan.
                                </span>
                                {provider === "kamooni" && (
                                    <span className={styles.time} aria-live="polite">
                                        <Clock3 size={16} aria-hidden="true" />
                                        {openingMessage(startDate, startTime, allDay, recurring)}
                                    </span>
                                )}
                            </span>
                        </label>
                        <label className={styles.provider}>
                            <input
                                type="radio"
                                name="provider"
                                value="external"
                                checked={provider === "external"}
                                aria-label="Med en extern möteslänk"
                                onChange={() => onProvider("external")}
                            />
                            <span>
                                <strong>Med en extern möteslänk</strong>
                                <span className={styles.hint}>
                                    Klistra in en länk från till exempel Zoom, Teams eller Google Meet.
                                </span>
                            </span>
                        </label>
                    </fieldset>
                    {provider === "external" && (
                        <label className="mt-4 block text-sm font-medium">
                            Möteslänk
                            <Input
                                className="mt-1.5"
                                id="virtualUrl"
                                type="url"
                                inputMode="url"
                                placeholder="https://…"
                                value={url}
                                onChange={(e) => onUrl(e.target.value)}
                            />
                        </label>
                    )}
                    {mode === "video" && hasSavedPlace && (
                        <div className="mt-3 text-sm text-amber-900" role="status">
                            Den sparade platsen tas bort när du sparar. Välj ”På plats och via video” för att behålla
                            den.
                        </div>
                    )}
                </div>
            )}
            {mode !== "video" && (
                <div className={styles.section}>
                    <div className="mb-3 text-base font-semibold">Plats för eventet</div>
                    {children}
                </div>
            )}
        </div>
    );
}
