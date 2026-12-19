import * as Tone from "tone";

/**
 * Mic capture for a vocal layer, on the same audio clock the take plays from. A layer has to land
 * on the take sample for sample, and MediaRecorder can't say when its first sample was taken — so
 * the mic goes into Tone's own AudioContext through an AudioWorklet that hands back raw PCM along
 * with the context frame each block was captured at. Studio starts the take on that same clock,
 * so the two line up exactly; what's left is the output and input latency, which are measured
 * (outputLatencySeconds, the track's own `latency`) and taken out by the caller.
 */

const WORKLET_SOURCE = `
class LayerCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._on = true;
    this._chunk = new Float32Array(8192);
    this._fill = 0;
    this._chunkFrame = -1;
    this._peak = 0;
    this._peakCount = 0;
    this.port.onmessage = (e) => {
      if (e.data === "stop") {
        this._flush();
        this._on = false;
        this.port.postMessage({ type: "done" });
      }
    };
  }
  _flush() {
    if (this._fill === 0) return;
    const data = this._chunk.slice(0, this._fill);
    this.port.postMessage({ type: "chunk", frame: this._chunkFrame, data }, [data.buffer]);
    this._fill = 0;
    this._chunkFrame = -1;
  }
  process(inputs) {
    if (!this._on) return false;
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    // A block that doesn't continue the chunk (the input dropped out for a while) starts a new
    // one, so every chunk is contiguous and its frame is exact.
    if (this._chunkFrame >= 0 && this._chunkFrame + this._fill !== currentFrame) this._flush();
    if (this._chunkFrame < 0) this._chunkFrame = currentFrame;
    for (let i = 0; i < input.length; i++) {
      this._chunk[this._fill++] = input[i];
      const a = input[i] < 0 ? -input[i] : input[i];
      if (a > this._peak) this._peak = a;
    }
    if (this._fill + 128 > this._chunk.length) this._flush();
    // A level for the meter, ~20 times a second.
    if (++this._peakCount >= Math.round(sampleRate / 128 / 20)) {
      this.port.postMessage({ type: "level", peak: this._peak });
      this._peak = 0;
      this._peakCount = 0;
    }
    return true;
  }
}
registerProcessor("layer-capture", LayerCaptureProcessor);
`;

// Same capture settings as the take itself (record.tsx's MIC_CONSTRAINTS): every bit of browser
// voice processing off, mono, 48kHz, shortest buffering — a layer must sound like the same mic as
// the lead it's stacked on. The layer recorder's live monitor opens the mic with these exact
// settings too, so Chrome serves both from the one open device.
export const MIC_CONSTRAINTS: MediaTrackConstraints & Record<string, unknown> = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  sampleRate: { ideal: 48000 },
  channelCount: { ideal: 1 },
  latency: { ideal: 0 },
  googEchoCancellation: false,
  googEchoCancellation2: false,
  googAutoGainControl: false,
  googAutoGainControl2: false,
  googNoiseSuppression: false,
  googNoiseSuppression2: false,
  googHighpassFilter: false,
  googTypingNoiseDetection: false,
};

// Registered straight on the raw context rather than through Tone's addAudioWorkletModule, which
// only ever registers the first module it's given on a context.
const registered = new WeakMap<object, Promise<void>>();
function ensureModule(): Promise<void> {
  const raw = Tone.getContext().rawContext as unknown as BaseAudioContext;
  let pending = registered.get(raw);
  if (!pending) {
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
    pending = raw.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    pending.catch(() => registered.delete(raw));
    registered.set(raw, pending);
  }
  return pending;
}

export type CapturedLayer = {
  /** Mono PCM at the context's sample rate. */
  data: Float32Array<ArrayBuffer>;
  sampleRate: number;
  /** Context time (seconds) the first sample of `data` was captured at. */
  startTime: number;
  /** The mic's own capture latency, from its track settings (seconds). */
  inputLatency: number;
};

export type LayerCapture = {
  stop: () => Promise<CapturedLayer | null>;
  cancel: () => void;
};

/** Opens the mic and starts capturing right away. Throws when the mic can't be opened. */
export async function startLayerCapture(onLevel?: (peak: number) => void): Promise<LayerCapture> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS });
  const context = Tone.getContext();
  const stopStream = () => stream.getTracks().forEach((t) => t.stop());
  try {
    await ensureModule();
  } catch (err) {
    stopStream();
    throw err;
  }
  const settings = stream.getAudioTracks()[0]?.getSettings() as
    (MediaTrackSettings & { latency?: number }) | undefined;
  const inputLatency = Math.min(0.5, Math.max(0, settings?.latency ?? 0));
  const source = context.createMediaStreamSource(stream);
  const node = context.createAudioWorkletNode("layer-capture", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: "explicit",
    channelInterpretation: "speakers",
  });
  // Silent route to the output: a worklet whose output goes nowhere isn't reliably pulled by
  // every browser.
  const sink = context.createGain();
  sink.gain.value = 0;
  source.connect(node);
  node.connect(sink);
  sink.connect(context.rawContext.destination);

  const chunks: { frame: number; data: Float32Array }[] = [];
  let finish: (() => void) | null = null;
  node.port.onmessage = (e: MessageEvent) => {
    const msg = e.data as
      | { type: "chunk"; frame: number; data: Float32Array }
      | { type: "level"; peak: number }
      | { type: "done" };
    if (msg.type === "chunk") chunks.push({ frame: msg.frame, data: msg.data });
    else if (msg.type === "level") onLevel?.(msg.peak);
    else if (msg.type === "done") finish?.();
  };
  const teardown = () => {
    node.port.onmessage = null;
    try {
      source.disconnect();
      node.disconnect();
      sink.disconnect();
    } catch {
      // already torn down with the context
    }
    stopStream();
  };

  return {
    cancel: () => {
      node.port.postMessage("stop");
      teardown();
    },
    stop: async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
        node.port.postMessage("stop");
        // A context that's been suspended never answers: give up after a moment.
        setTimeout(resolve, 1500);
      });
      teardown();
      if (chunks.length === 0) return null;
      const first = chunks[0].frame;
      const last = chunks[chunks.length - 1];
      const length = last.frame + last.data.length - first;
      const data = new Float32Array(length);
      // Each chunk at its own frame: a dropout stays a gap of silence instead of pulling
      // everything after it early.
      for (const c of chunks) data.set(c.data, c.frame - first);
      const sampleRate = context.sampleRate;
      return { data, sampleRate, startTime: first / sampleRate, inputLatency };
    },
  };
}
