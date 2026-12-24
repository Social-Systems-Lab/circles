// The audio context resamples the current mix to mono 16 kHz for Whisper.
class SpeechInput extends AudioWorkletProcessor {
    constructor() {
        super();
        this.samples = new Float32Array(sampleRate * 12);
        this.count = 0;
        this.offset = 0;
        this.port.onmessage = () => {
            this.flush();
            this.port.postMessage({ done: true });
        };
    }

    flush() {
        const samples = this.samples.slice(0, this.count);
        // Skip silence, which can otherwise produce invented phrases.
        if (samples.some((value) => Math.abs(value) > 0.01))
            this.port.postMessage({ offset: this.offset, samples }, [samples.buffer]);
        this.offset += this.count / sampleRate;
        this.count = 0;
    }

    process(inputs) {
        const mono = inputs[0][0];
        if (mono) {
            this.samples.set(mono, this.count);
            this.count += mono.length;
            if (this.count === this.samples.length) this.flush();
        }
        return true;
    }
}
registerProcessor("speech-input", SpeechInput);
