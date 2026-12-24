// Consume only tracks published in this call. Never open another microphone or capture the meeting UI.
function publications(room) {
    return [room.localParticipant, ...room.remoteParticipants.values()].flatMap((person) =>
        [...person.trackPublications.values()]
            .filter((pub) => !pub.isMuted && pub.track?.mediaStreamTrack.readyState === "live")
            .map((pub) => ({ person, source: pub.source, track: pub.track.mediaStreamTrack })),
    );
}

function download(blob, extension) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "Kamooni-" + new Date().toISOString().replaceAll(":", "-") + "." + extension;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function mix(room, context) {
    const sources = new Map();
    const bus = context.createGain();
    const sync = () => {
        const audio = publications(room)
            .map((item) => item.track)
            .filter((track) => track.kind === "audio");
        for (const [track, input] of sources) {
            if (!audio.includes(track)) {
                input.disconnect();
                sources.delete(track);
            }
        }
        for (const track of audio) {
            if (sources.has(track)) continue;
            const input = context.createMediaStreamSource(new MediaStream([track]));
            input.connect(bus);
            sources.set(track, input);
        }
    };
    sync();
    const timer = setInterval(sync, 250);
    return {
        bus,
        close() {
            clearInterval(timer);
            bus.disconnect();
            void context.close();
        },
    };
}

function stage(room) {
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext("2d");
    const videos = new Map();
    const paint = () => {
        const tracks = publications(room).filter(({ track }) => track.kind === "video");
        const screens = tracks.filter(({ source }) => source === "screen_share");
        const visible = screens.length ? screens : tracks;
        for (const [track, video] of videos) {
            if (!visible.some((item) => item.track === track)) {
                video.srcObject = null;
                videos.delete(track);
            }
        }
        ctx.fillStyle = "#111b20";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "white";
        ctx.font = "24px sans-serif";
        if (!visible.length) ctx.fillText("Kamooni · Audio only", 48, 64);
        const cols = Math.ceil(Math.sqrt(visible.length));
        const w = canvas.width / cols;
        const h = canvas.height / Math.ceil(visible.length / cols);
        visible.forEach(({ track }, index) => {
            if (!videos.has(track)) {
                const video = document.createElement("video");
                video.muted = video.playsInline = true;
                video.srcObject = new MediaStream([track]);
                video.play().catch(() => {});
                videos.set(track, video);
            }
            const video = videos.get(track);
            if (!video.videoWidth || video.readyState < 2) return;
            const scale = Math.min(w / video.videoWidth, h / video.videoHeight);
            const width = video.videoWidth * scale;
            const height = video.videoHeight * scale;
            ctx.drawImage(
                video,
                (index % cols) * w + (w - width) / 2,
                Math.floor(index / cols) * h + (h - height) / 2,
                width,
                height,
            );
        });
    };
    const stream = canvas.captureStream(15);
    const timer = setInterval(paint, 1000 / 15);
    return {
        stream,
        close() {
            clearInterval(timer);
            for (const video of videos.values()) video.srcObject = null;
            stream.getTracks().forEach((track) => track.stop());
        },
    };
}

export function recordMeeting(room, fail) {
    const audio = new AudioContext();
    const mixdown = mix(room, audio);
    let output;
    try {
        const sound = audio.createMediaStreamDestination();
        mixdown.bus.connect(sound);
        output = stage(room);
        output.stream.addTrack(sound.stream.getAudioTracks()[0]);
        const recorder = new MediaRecorder(output.stream);
        const chunks = [];
        recorder.ondataavailable = ({ data }) => {
            if (data.size) chunks.push(data);
        };
        recorder.onstop = () => {
            if (chunks.length)
                download(
                    new Blob(chunks, { type: recorder.mimeType }),
                    recorder.mimeType.includes("mp4") ? "mp4" : "webm",
                );
        };
        recorder.onerror = fail;
        recorder.start(2000);
        return () => {
            if (recorder.state !== "inactive") recorder.stop();
            output.close();
            mixdown.close();
        };
    } catch (error) {
        output?.close();
        mixdown.close();
        throw error;
    }
}

export function transcribeMeeting(room, apiPath, update, fail) {
    const worker = new Worker(apiPath + "/transcribe.js", { type: "module" });
    const audio = new AudioContext({ sampleRate: 16000 });
    const lines = [];
    let input,
        mixdown,
        closed = false,
        finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        worker.terminate();
        if (lines.length) download(new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" }), "txt");
    };
    const error = () => {
        finish();
        fail();
    };
    worker.onerror = error;
    worker.onmessage = async ({ data }) => {
        if (data.failed) return error();
        if (data.done) return finish();
        if (data.ready) {
            try {
                await audio.audioWorklet.addModule(apiPath + "/speech-input.js");
                if (closed) return;
                input = new AudioWorkletNode(audio, "speech-input", { channelCount: 1, channelCountMode: "explicit" });
                input.port.onmessage = ({ data }) => {
                    worker.postMessage(data, data.samples ? [data.samples.buffer] : []);
                    if (data.done) mixdown.close();
                };
                mixdown = mix(room, audio);
                mixdown.bus.connect(input);
                // The worklet outputs silence. Keep it running across gaps between speakers.
                input.connect(audio.destination);
                update("Listening for English speech…");
            } catch {
                if (!closed) error();
            }
        } else if (data.text) {
            const clock = new Date(data.offset * 1000).toISOString().slice(11, 19);
            lines.push(clock + "  " + data.text);
            if (!closed) update(data.text);
        }
    };
    worker.postMessage({ init: true });
    return () => {
        closed = true;
        if (mixdown && !finished) {
            mixdown.bus.disconnect();
            input.port.postMessage("flush");
        } else {
            if (mixdown) mixdown.close();
            else void audio.close();
            finish();
        }
    };
}
