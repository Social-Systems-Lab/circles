"use client";

import { useEffect, useRef, useState } from "react";
import { CircleDot, Captions, Ellipsis } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { recordMeeting, transcribeMeeting } from "./meeting-capture";

export default function HostTools({ session, apiPath, compact, refresh }) {
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [caption, setCaption] = useState("");
    const [error, setError] = useState("");
    const active = useRef({});
    const mounted = useRef(false);
    useEffect(() => {
        mounted.current = true;
        const captures = active.current;
        const warn = (event) => {
            if (captures.record || captures.transcribe) event.preventDefault();
        };
        window.addEventListener("beforeunload", warn);
        return () => {
            mounted.current = false;
            window.removeEventListener("beforeunload", warn);
            for (const stop of Object.values(captures)) stop();
        };
    }, []);

    async function toggle(kind, failed = false) {
        const post = (path) => window.KamooniCall.post(path, session.control, { eventId: session.eventId });
        const captures = active.current;
        const stop = captures[kind];
        setBusy(true);
        setError("");
        try {
            if (stop || failed) {
                delete captures[kind];
                stop?.();
                if (kind === "transcribe") setCaption("");
                await post("stop-" + kind);
                if (failed) throw Error();
            } else {
                // Notify the entire room before touching published media.
                await post(kind);
                if (!mounted.current) return;
                const fail = () => {
                    if (mounted.current) void toggle(kind, true);
                };
                if (kind === "record") {
                    captures.record = recordMeeting(session.room, fail);
                } else {
                    setCaption("Loading the English speech model…");
                    captures.transcribe = transcribeMeeting(session.room, apiPath, setCaption, fail);
                }
                setOpen(false);
            }
        } catch {
            if (!stop && !failed) await post("stop-" + kind).catch(() => {});
            if (kind === "transcribe") setCaption("");
            setError(
                kind === "record"
                    ? "Recording unavailable. Check your browser and retry."
                    : "Transcription unavailable. Check the model download and your browser.",
            );
        } finally {
            if (mounted.current) {
                setBusy(false);
                void refresh();
            }
        }
    }

    return (
        <>
            {!compact && (
                <Button
                    variant="outline"
                    aria-label="Recording and transcript"
                    title="Recording and transcript"
                    onClick={() => setOpen(true)}
                >
                    <Ellipsis />
                    More
                </Button>
            )}
            {!compact && caption && (
                <div className="live-caption" aria-live="polite">
                    {caption}
                </div>
            )}
            {error && (
                <p role="alert" onClick={() => setError("")}>
                    {error}
                </p>
            )}
            <Dialog open={open && !compact} onOpenChange={setOpen}>
                <DialogContent>
                    <DialogTitle>Recording and transcript</DialogTitle>
                    <DialogDescription>
                        Get everyone’s permission first. A notice appears for everyone. Files stay on this device. Stop
                        each tool to download its file before closing this tab.
                    </DialogDescription>
                    <Button
                        disabled={busy || !window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream}
                        onClick={() => toggle("record")}
                    >
                        <CircleDot className="mr-2 h-4 w-4" />
                        {active.current.record ? "Stop and save recording" : "Start recording"}
                    </Button>
                    <p className="text-sm text-slate-600">
                        Records shared screens or the camera grid with call audio. Keep this tab visible for smooth
                        video.
                    </p>
                    <Button
                        disabled={busy || !window.AudioWorkletNode || !window.Worker}
                        onClick={() => toggle("transcribe")}
                    >
                        <Captions className="mr-2 h-4 w-4" />
                        {active.current.transcribe ? "Stop and save transcript" : "Start transcription"}
                    </Button>
                    <p className="text-sm text-slate-600">
                        English speech is processed in this browser after a one-time Whisper download from Hugging Face.
                        Automatic transcripts can contain errors. The last line may take a moment to finish.
                    </p>
                </DialogContent>
            </Dialog>
        </>
    );
}
