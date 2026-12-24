"use client";

import { Clock3, MapPin, Presentation, Video } from "lucide-react";
import { Input } from "@/components/ui/input";
import { openingMessage, type AttendanceMode, type VideoProvider } from "./event-attendance";
import styles from "./event-attendance.module.css";

const modes = [
    { id: "place", label: "In person", Icon: MapPin },
    { id: "video", label: "Video meeting", Icon: Video },
    { id: "hybrid", label: "In person and online", Icon: Presentation },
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
                <legend>How will people attend?</legend>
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
                        <legend>Where will the video call take place?</legend>
                        <label className={styles.provider}>
                            <input
                                type="radio"
                                name="provider"
                                value="kamooni"
                                checked={provider === "kamooni"}
                                aria-label="On Kamooni"
                                onChange={() => onProvider("kamooni")}
                            />
                            <span>
                                <strong>On Kamooni</strong>
                                <span className={styles.hint}>
                                    {recurring
                                        ? "Each date gets its own video room."
                                        : "Kamooni will create a video room for you."}{" "}
                                    Share the event link after publishing so people can RSVP and join.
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
                                aria-label="Use an external link"
                                onChange={() => onProvider("external")}
                            />
                            <span>
                                <strong>Use an external link</strong>
                                <span className={styles.hint}>
                                    Paste a link from Zoom, Teams or Google Meet.
                                </span>
                            </span>
                        </label>
                    </fieldset>
                    {provider === "external" && (
                        <label className="mt-4 block text-sm font-medium">
                            Meeting link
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
                            Saving will remove the location. Choose “In person and online” to keep it.
                        </div>
                    )}
                </div>
            )}
            {mode !== "video" && (
                <div className={styles.section}>
                    <div className="mb-3 text-base font-semibold">Event location</div>
                    {children}
                </div>
            )}
        </div>
    );
}
