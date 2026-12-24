// This module runs in a dedicated browser worker. Only public model files are fetched.
import { env, pipeline } from "./transformers.min.js";

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL(".", self.location.href).href;
env.backends.onnx.wasm.numThreads = 1;

let recognizer;
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
    queue = queue
        .then(async () => {
            if (data.init) {
                recognizer = await pipeline("automatic-speech-recognition", "onnx-community/whisper-tiny", {
                    revision: "ff4177021cc41f7db950912b73ea4fdf7d01d8e7",
                    dtype: "q8",
                    device: "wasm",
                });
                self.postMessage({ ready: true });
            } else if (data.done) {
                self.postMessage({ done: true });
            } else {
                const result = await recognizer(data.samples, { language: "english", task: "transcribe" });
                self.postMessage({ text: result.text.trim(), offset: data.offset });
            }
        })
        .catch(() => self.postMessage({ failed: true }));
};
